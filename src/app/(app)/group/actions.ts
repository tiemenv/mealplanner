"use server";

import { revalidatePath } from "next/cache";
import { dbConnect } from "@/lib/mongoose";
import { getSession, rejectImpersonators } from "@/lib/workspace";
import { Group, type GroupDoc } from "@/models/Group";
import { Invite, type InviteDoc } from "@/models/Invite";
import { UserProfile } from "@/models/UserProfile";
import { Meal, type MealDoc } from "@/models/Meal";
import { MealPlan, type MealPlanDoc } from "@/models/MealPlan";
import { getDefaultWeekStart } from "@/lib/week";
import { findUnsharedMeals, mealFingerprint } from "@/lib/library-merge";

export interface ActionResult {
  ok: boolean;
  error?: string;
}

function revalidateAll() {
  revalidatePath("/group");
  revalidatePath("/library");
  revalidatePath("/planner");
}

export async function setHouseholdSize(size: number): Promise<ActionResult> {
  const session = await getSession();
  const n = Math.round(size);
  if (!Number.isFinite(n) || n < 1 || n > 50) {
    return { ok: false, error: "Enter a household size between 1 and 50." };
  }

  await dbConnect();
  if (session.workspace.type === "group" && session.workspace.group) {
    await Group.updateOne(
      { _id: session.workspace.group.id },
      { $set: { householdSize: n } }
    );
  } else {
    await UserProfile.updateOne(
      { clerkId: session.clerkId },
      { $set: { householdSize: n } }
    );
  }

  revalidateAll();
  return { ok: true };
}

/**
 * Combines a member's personal library into a group's shared one. Meals the
 * group doesn't have yet are copied in — never moved, so the personal
 * workspace stays intact and leaving the group restores it exactly — and the
 * member's plans from the current planning week onward fill in any week the
 * household hasn't planned. Exact duplicates are skipped, so running it more
 * than once (or after someone left and rejoined) adds nothing twice.
 */
async function mergePersonalLibrary(
  clerkId: string,
  groupOwnerKey: string
): Promise<{ mealsAdded: number }> {
  const fromOwnerKey = `user:${clerkId}`;
  const [personalMeals, groupMeals] = (await Promise.all([
    Meal.find({ ownerKey: fromOwnerKey }).lean(),
    Meal.find({ ownerKey: groupOwnerKey }).lean(),
  ])) as unknown as [MealDoc[], MealDoc[]];

  const unshared = findUnsharedMeals(personalMeals, groupMeals);

  // Every personal meal must resolve to a group meal id: the copied ones to
  // their new document, the skipped duplicates to the existing copy — either
  // way the plans brought over below point at a real shared meal.
  const existingIdByFingerprint = new Map(
    groupMeals.map((g) => [mealFingerprint(g), g._id.toString()] as const)
  );
  const idMap = new Map<string, string>();
  if (unshared.length > 0) {
    const inserted = (await Meal.insertMany(
      unshared.map((m) => ({
        ownerKey: groupOwnerKey,
        name: m.name,
        diet: m.diet,
        mealTypes: m.mealTypes,
        cuisine: m.cuisine,
        imageUrl: m.imageUrl,
        ingredients: m.ingredients,
        recipe: m.recipe,
        recipeUrl: m.recipeUrl,
        sourceCollection: m.sourceCollection,
        sourceMealKey: m.sourceMealKey,
        createdByClerkId: m.createdByClerkId,
      }))
    )) as unknown as MealDoc[];
    unshared.forEach((m, i) =>
      idMap.set(m._id.toString(), inserted[i]._id.toString())
    );
  }
  for (const m of personalMeals) {
    if (idMap.has(m._id.toString())) continue;
    const existingId = existingIdByFingerprint.get(mealFingerprint(m));
    if (existingId) idMap.set(m._id.toString(), existingId);
  }

  // Weeks already past stay personal; only the week being planned and the
  // future are shared with the household, and never over an existing plan.
  const fromWeek = getDefaultWeekStart();
  const plans = (await MealPlan.find({
    ownerKey: fromOwnerKey,
    weekStart: { $gte: fromWeek },
  }).lean()) as unknown as MealPlanDoc[];
  const plannedWeeks = new Set(
    ((await MealPlan.find({
      ownerKey: groupOwnerKey,
      weekStart: { $gte: fromWeek },
    })
      .select("weekStart")
      .lean()) as unknown as { weekStart: string }[]).map((p) => p.weekStart)
  );
  const plansToAdd = plans.filter((p) => !plannedWeeks.has(p.weekStart));

  if (plansToAdd.length > 0) {
    await MealPlan.insertMany(
      plansToAdd.map((p) => ({
        ownerKey: groupOwnerKey,
        weekStart: p.weekStart,
        vegPercent: p.vegPercent,
        createdByClerkId: clerkId,
        slots: (p.slots ?? []).map((s) => ({
          day: s.day,
          mealType: s.mealType,
          mealId: s.mealId ? (idMap.get(s.mealId.toString()) ?? null) : null,
          locked: s.locked ?? false,
          wildcard: s.wildcard ?? false,
        })),
      }))
    );
  }

  return { mealsAdded: unshared.length };
}

export async function createGroup(name: string): Promise<ActionResult> {
  const session = await getSession();
  if (session.workspace.type === "group") {
    return { ok: false, error: "Leave your current group first." };
  }
  if (!name?.trim()) return { ok: false, error: "Group name is required." };

  await dbConnect();
  const group = await Group.create({
    name: name.trim(),
    ownerClerkId: session.clerkId,
    memberClerkIds: [session.clerkId],
  });

  // Combine libraries: the group starts with a copy of the creator's meals
  // (never a move, so leaving restores the personal view) plus their current
  // and future plans. Best effort — a failure leaves the group empty and the
  // standing import card on the group page offers a retry, so this must not
  // block the creation itself.
  try {
    await mergePersonalLibrary(
      session.clerkId,
      `group:${group._id.toString()}`
    );
  } catch {
    // Fall through to the empty group.
  }

  await UserProfile.updateOne(
    { clerkId: session.clerkId },
    { $set: { groupId: group._id } }
  );

  revalidateAll();
  return { ok: true };
}

/**
 * Brings the signed-in member's personal library into their group — the
 * manual version of the automatic merge on create/accept, for groups that
 * predate it or meals added since joining. Deduplication makes it safe to
 * run any time; it only ever adds what the household doesn't have.
 */
export async function importPersonalLibrary(): Promise<
  ActionResult & { mealsAdded?: number }
> {
  const impersonationError = await rejectImpersonators();
  if (impersonationError) return { ok: false, error: impersonationError };

  const session = await getSession();
  if (session.workspace.type !== "group" || !session.workspace.group) {
    return { ok: false, error: "Create or join a group first." };
  }

  await dbConnect();
  try {
    const { mealsAdded } = await mergePersonalLibrary(
      session.clerkId,
      session.workspace.ownerKey
    );
    if (mealsAdded === 0) {
      return {
        ok: false,
        error: "Your personal library is already part of this household.",
      };
    }
    revalidateAll();
    return { ok: true, mealsAdded };
  } catch {
    return { ok: false, error: "Could not import your personal library." };
  }
}

export async function inviteMember(email: string): Promise<ActionResult> {
  const session = await getSession();
  if (session.workspace.type !== "group" || !session.workspace.group) {
    return { ok: false, error: "Create or join a group first." };
  }

  const clean = email?.trim().toLowerCase();
  if (!clean || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(clean)) {
    return { ok: false, error: "Enter a valid email address." };
  }
  if (clean === session.email) {
    return { ok: false, error: "You're already in this group." };
  }

  await dbConnect();
  const groupId = session.workspace.group.id;

  // Already a member?
  const member = await UserProfile.findOne({
    email: clean,
    groupId,
  }).lean();
  if (member) return { ok: false, error: "That person is already a member." };

  try {
    await Invite.findOneAndUpdate(
      { groupId, email: clean },
      {
        $set: {
          status: "pending",
          groupName: session.workspace.group.name,
          invitedByClerkId: session.clerkId,
          invitedByName: session.name,
        },
        $setOnInsert: { groupId, email: clean },
      },
      { upsert: true, returnDocument: "after" }
    );
  } catch {
    return { ok: false, error: "Could not create invite." };
  }

  revalidateAll();
  return { ok: true };
}

export async function acceptInvite(inviteId: string): Promise<ActionResult> {
  const impersonationError = await rejectImpersonators();
  if (impersonationError) return { ok: false, error: impersonationError };

  const session = await getSession();
  if (session.workspace.type === "group") {
    return {
      ok: false,
      error: "Leave your current group before joining another.",
    };
  }

  await dbConnect();
  const invite = (await Invite.findById(inviteId).lean()) as InviteDoc | null;
  if (!invite || invite.email !== session.email) {
    return { ok: false, error: "Invite not found." };
  }
  if (invite.status !== "pending") {
    return { ok: false, error: "This invite is no longer valid." };
  }

  const group = (await Group.findById(invite.groupId).lean()) as GroupDoc | null;
  if (!group) {
    await Invite.updateOne({ _id: inviteId }, { $set: { status: "declined" } });
    return { ok: false, error: "That group no longer exists." };
  }

  await Group.updateOne(
    { _id: group._id },
    { $addToSet: { memberClerkIds: session.clerkId } }
  );
  await UserProfile.updateOne(
    { clerkId: session.clerkId },
    { $set: { groupId: group._id } }
  );
  await Invite.updateOne({ _id: inviteId }, { $set: { status: "accepted" } });

  // Combine libraries: the joining member's meals become part of the shared
  // library (a copy, deduped against what the group already has). Best
  // effort — a failure leaves them in the group with the standing import
  // card on the group page to retry from.
  try {
    await mergePersonalLibrary(session.clerkId, group._id.toString());
  } catch {
    // Member can import manually from the group page.
  }

  revalidateAll();
  return { ok: true };
}

export async function declineInvite(inviteId: string): Promise<ActionResult> {
  const session = await getSession();
  await dbConnect();
  await Invite.updateOne(
    { _id: inviteId, email: session.email },
    { $set: { status: "declined" } }
  );
  revalidateAll();
  return { ok: true };
}

export async function revokeInvite(inviteId: string): Promise<ActionResult> {
  const session = await getSession();
  if (session.workspace.type !== "group" || !session.workspace.group) {
    return { ok: false, error: "Not in a group." };
  }
  await dbConnect();
  await Invite.deleteOne({
    _id: inviteId,
    groupId: session.workspace.group.id,
  });
  revalidateAll();
  return { ok: true };
}

export async function leaveGroup(): Promise<ActionResult> {
  const impersonationError = await rejectImpersonators();
  if (impersonationError) return { ok: false, error: impersonationError };

  const session = await getSession();
  if (session.workspace.type !== "group" || !session.workspace.group) {
    return { ok: false, error: "You're not in a group." };
  }

  await dbConnect();
  const groupId = session.workspace.group.id;
  const remaining = session.workspace.group.memberClerkIds.filter(
    (id) => id !== session.clerkId
  );

  await UserProfile.updateOne(
    { clerkId: session.clerkId },
    { $set: { groupId: null } }
  );

  if (remaining.length === 0) {
    // Last member out — clean up the shared group and its data.
    await Meal.deleteMany({ ownerKey: `group:${groupId}` });
    await MealPlan.deleteMany({ ownerKey: `group:${groupId}` });
    await Invite.deleteMany({ groupId });
    await Group.deleteOne({ _id: groupId });
  } else {
    const update: Record<string, unknown> = {
      $set: { memberClerkIds: remaining },
    };
    // Transfer ownership if the owner is leaving.
    if (session.workspace.group.ownerClerkId === session.clerkId) {
      (update.$set as Record<string, unknown>).ownerClerkId = remaining[0];
    }
    await Group.updateOne({ _id: groupId }, update);
  }

  revalidateAll();
  return { ok: true };
}

export async function removeMember(clerkId: string): Promise<ActionResult> {
  const impersonationError = await rejectImpersonators();
  if (impersonationError) return { ok: false, error: impersonationError };

  const session = await getSession();
  if (session.workspace.type !== "group" || !session.workspace.group) {
    return { ok: false, error: "Not in a group." };
  }
  if (session.workspace.group.ownerClerkId !== session.clerkId) {
    return { ok: false, error: "Only the group owner can remove members." };
  }
  if (clerkId === session.clerkId) {
    return { ok: false, error: "Use “Leave group” to remove yourself." };
  }

  await dbConnect();
  const groupId = session.workspace.group.id;
  await Group.updateOne(
    { _id: groupId },
    { $pull: { memberClerkIds: clerkId } }
  );
  await UserProfile.updateOne(
    { clerkId, groupId },
    { $set: { groupId: null } }
  );

  revalidateAll();
  return { ok: true };
}
