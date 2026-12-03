// Whop -> RedMatch subscription sync.
//
// Whop is the source of truth for billing. Every Whop state change is funnelled
// through `syncSubscription`, which writes the row AND reconciles the private
// Telegram channel in the same call: an entitled member gets the invite, anyone
// else (unpaid, failed renewal, cancelled, expired) is removed from the channel.
import "server-only"

import { createAdminClient } from "@/lib/supabase/admin"
import { syncSubscription } from "@/lib/stripe/sync"
import { pricingPlans } from "@/lib/data"
import { logEvent } from "@/lib/logging"
import { retrieveWhopMembership, type WhopMembership } from "./client"

/**
 * The status persisted for a Whop membership.
 *
 * Only `active` and `trialing` grant access. A scheduled cancellation
 * (`canceling` / `cancel_at_period_end`) is cut immediately, matching the rule
 * already applied to Stripe: a member who cancels leaves the channel now.
 * `past_due` (failed renewal) and `unresolved` revoke access too, so a member
 * who stops paying is ejected as soon as Whop reports it.
 */
export function whopEffectiveStatus(membership: Pick<WhopMembership, "status" | "cancel_at_period_end">): string {
  if (membership.cancel_at_period_end === true) return "canceled"
  switch (membership.status) {
    case "active":
      return "active"
    case "trialing":
      return "trialing"
    case "past_due":
    case "unresolved":
      return "past_due"
    case "completed":
    case "expired":
      return "expired"
    case "canceled":
    case "canceling":
      return "canceled"
    default:
      return "incomplete"
  }
}

/** Maps a Whop variant (`plan_...`) onto our plan id. */
function planForVariant(variantId: string | null | undefined): string | null {
  if (!variantId) return null
  return pricingPlans.find((p) => p.whopPlanId === variantId)?.id ?? null
}

/**
 * Finds the RedMatch account behind a membership. The `user_id` we stamped on
 * the checkout is authoritative; the stored membership id covers renewals of a
 * membership created before metadata was available.
 */
async function resolveUserId(membership: WhopMembership): Promise<string | null> {
  const fromMetadata = membership.metadata?.user_id
  if (typeof fromMetadata === "string" && /^[0-9a-f-]{36}$/i.test(fromMetadata)) return fromMetadata

  const supabase = createAdminClient()
  if (!supabase) return null
  const { data } = await supabase
    .from("subscriptions")
    .select("user_id")
    .eq("whop_membership_id", membership.id)
    .maybeSingle()
  return data?.user_id ? String(data.user_id) : null
}

/** Applies one membership's state to the database and the Telegram channel. */
export async function syncWhopMembership(membership: WhopMembership): Promise<{ ok: boolean; userId: string | null }> {
  const userId = await resolveUserId(membership)
  if (!userId) {
    logEvent("whop_membership_unmatched", { membershipId: membership.id })
    return { ok: false, userId: null }
  }

  const status = whopEffectiveStatus(membership)
  const result = await syncSubscription({
    userId,
    plan: planForVariant(membership.variant_id),
    status,
    currentPeriodEnd: membership.current_period_end ?? membership.expires_at ?? null,
    whopMembershipId: membership.id,
    whopUserId: membership.user_id ?? null,
  })

  logEvent("whop_membership_synced", { userId, membershipId: membership.id, whopStatus: membership.status, status })
  return { ok: result.ok, userId }
}

/** Re-reads one membership from Whop (events can arrive out of order). */
export async function syncWhopMembershipById(id: string): Promise<{ ok: boolean; userId: string | null }> {
  const membership = await retrieveWhopMembership(id)
  return syncWhopMembership(membership)
}

/**
 * Re-reads every stored Whop membership and re-applies its true state. Heals
 * any webhook Whop failed to deliver, so an unpaid member can never stay in the
 * channel because one event was lost. Safe to run repeatedly.
 */
export async function reconcileAllFromWhop(): Promise<{ ok: boolean; checked: number; updated: number; error?: string }> {
  const supabase = createAdminClient()
  if (!supabase) return { ok: false, checked: 0, updated: 0, error: "Base indisponible" }

  const { data, error } = await supabase
    .from("subscriptions")
    .select("whop_membership_id")
    .not("whop_membership_id", "is", null)
  if (error) return { ok: false, checked: 0, updated: 0, error: error.message }

  const rows = data ?? []
  let updated = 0
  for (const row of rows) {
    try {
      const result = await syncWhopMembershipById(String(row.whop_membership_id))
      if (result.ok) updated += 1
    } catch {
      // One unreadable membership must not abort the whole pass.
    }
  }

  logEvent("whop_reconciled", { checked: rows.length, updated })
  return { ok: true, checked: rows.length, updated }
}
