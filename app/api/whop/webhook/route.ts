// Whop webhook — the only place premium access is granted or withdrawn.
//
// The raw body is verified with the Standard Webhooks signature before
// anything is read from it. An unverified event never grants access.
import { NextResponse } from "next/server"
import { unwrapWebhook } from "@whop/sdk/helpers"

import { createAdminClient } from "@/lib/supabase/admin"
import { hasWhopApiKey, type WhopMembership } from "@/lib/whop/client"
import { syncSubscription } from "@/lib/stripe/sync"
import { syncWhopMembership, syncWhopMembershipById } from "@/lib/whop/sync"
import { logEvent } from "@/lib/logging"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

type WhopEvent = { id?: string; type: string; data: Record<string, unknown> }

export async function POST(request: Request) {
  const secret = process.env.WHOP_WEBHOOK_SECRET?.trim()
  if (!secret) {
    logEvent("whop_webhook_rejected", { reason: "not_configured" })
    return NextResponse.json({ ok: false, error: "not_configured" }, { status: 503 })
  }

  const raw = await request.text()
  let event: WhopEvent
  try {
    event = unwrapWebhook<WhopEvent>(raw, { headers: Object.fromEntries(request.headers), key: secret })
  } catch {
    logEvent("whop_webhook_rejected", { reason: "bad_signature" })
    return NextResponse.json({ ok: false, error: "invalid_signature" }, { status: 400 })
  }

  const eventId = request.headers.get("webhook-id") ?? event.id ?? null
  const supabase = createAdminClient()

  // Whop delivers at least once: skip an event already applied.
  if (eventId && supabase) {
    const { data } = await supabase.from("whop_webhook_events").select("id").eq("id", eventId).maybeSingle()
    if (data) return NextResponse.json({ received: true, duplicate: true })
  }

  logEvent("whop_webhook_received", { type: event.type, id: eventId })

  try {
    await handleEvent(event)
  } catch (error) {
    // 500 makes Whop retry; nothing is granted on error.
    logEvent("whop_webhook_rejected", {
      reason: "handler_error",
      type: event.type,
      detail: error instanceof Error ? error.message.slice(0, 200) : "unknown",
    })
    return NextResponse.json({ ok: false }, { status: 500 })
  }

  if (eventId && supabase) {
    await supabase.from("whop_webhook_events").insert({ id: eventId, type: event.type })
  }

  return NextResponse.json({ received: true })
}

async function handleEvent(event: WhopEvent) {
  const data = event.data ?? {}

  if (event.type.startsWith("membership.")) {
    const membership = data as unknown as WhopMembership
    if (!membership.id) return
    // Prefer live state: Whop does not guarantee event order.
    if (hasWhopApiKey()) await syncWhopMembershipById(membership.id)
    else await syncWhopMembership(membership)
    return
  }

  if (event.type === "payment.succeeded" || event.type === "payment.failed") {
    const membershipId = membershipIdOfPayment(data)
    if (!membershipId) return

    if (hasWhopApiKey()) {
      await syncWhopMembershipById(membershipId)
      return
    }

    // No API key to read live state: a failed payment still cuts access.
    if (event.type === "payment.failed") {
      const userId = userIdOfPayment(data) ?? (await userIdForMembership(membershipId))
      if (userId) {
        await syncSubscription({ userId, status: "past_due", currentPeriodEnd: null, whopMembershipId: membershipId })
      }
    }
  }
}

function membershipIdOfPayment(data: Record<string, unknown>): string | null {
  if (typeof data.membership_id === "string") return data.membership_id
  const nested = data.membership as { id?: unknown } | undefined
  return typeof nested?.id === "string" ? nested.id : null
}

function userIdOfPayment(data: Record<string, unknown>): string | null {
  const meta = data.metadata as { user_id?: unknown } | null | undefined
  return typeof meta?.user_id === "string" ? meta.user_id : null
}

async function userIdForMembership(membershipId: string): Promise<string | null> {
  const supabase = createAdminClient()
  if (!supabase) return null
  const { data } = await supabase
    .from("subscriptions")
    .select("user_id")
    .eq("whop_membership_id", membershipId)
    .maybeSingle()
  return data?.user_id ? String(data.user_id) : null
}
