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
 * Seeds a fresh group workspace with the creator's personal data, so moving
 * into a household doesn't start from an empty library. Meals are copied,
 * never moved: the personal workspace stays intact, so leaving the group
 * brings the personal view back exactly as it was. Plans from the current
 * planning week onward follow along, with slot meal ids remapped to the
 * copied meals. Returns the number of meals carried over.
 */
async function carryOverPersonalLibrary(
  clerkId: string,
  toOwnerKey: string
): Promise<number> {
  const fromOwnerKey = `user:${clerkId}`;
  const personalMeals = (await Meal.find({ ownerKey: fromOwnerKey })
    .lean()) as unknown as MealDoc[];

  const idMap = new Map<string, string>();
  if (personalMeals.length > 0) {
    const inserted = (await Meal.insertMany(
      personalMeals.map((m) => ({
        ownerKey: toOwnerKey,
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
    personalMeals.forEach((m, i) =>
      idMap.set(m._id.toString(), inserted[i]._id.toString())
    );
  }

  // Weeks already past stay in the personal workspace; only the week being
  // planned and the future are shared with the household.
  const plans = (await MealPlan.find({
    ownerKey: fromOwnerKey,
    weekStart: { $gte: getDefaultWeekStart() },
  }).lean()) as unknown as MealPlanDoc[];

  if (plans.length > 0) {
    await MealPlan.insertMany(
      plans.map((p) => ({
        ownerKey: toOwnerKey,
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

  return personalMeals.length;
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

  // Best effort: if the carry-over fails the group starts empty and the
  // owner can still import their personal library from the group page, so
  // a failure here must not block the creation itself.
  try {
    await carryOverPersonalLibrary(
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
 * Brings the owner's personal library into an empty group — the manual
 * version of the automatic carry-over, for groups created before it existed.
 * Only offered while the group library is still empty, so the import can
 * never duplicate meals that are already shared.
 */
export async function importPersonalLibrary(): Promise<
  ActionResult & { count?: number }
> {
  const impersonationError = await rejectImpersonators();
  if (impersonationError) return { ok: false, error: impersonationError };

  const session = await getSession();
  if (session.workspace.type !== "group" || !session.workspace.group) {
    return { ok: false, error: "Create or join a group first." };
  }
  if (session.workspace.group.ownerClerkId !== session.clerkId) {
    return {
      ok: false,
      error: "Only the group owner can import their personal library.",
    };
  }

  await dbConnect();
  const [groupMealCount, personalMealCount] = await Promise.all([
    Meal.countDocuments({ ownerKey: session.workspace.ownerKey }),
    Meal.countDocuments({ ownerKey: `user:${session.clerkId}` }),
  ]);
  if (groupMealCount > 0) {
    return { ok: false, error: "This group already has meals." };
  }
  if (personalMealCount === 0) {
    return { ok: false, error: "Your personal library is empty." };
  }

  try {
    const count = await carryOverPersonalLibrary(
      session.clerkId,
      session.workspace.ownerKey
    );
    revalidateAll();
    return { ok: true, count };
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
