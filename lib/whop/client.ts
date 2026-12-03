// Minimal server-side client for the Whop REST API (v1).
//
// Only the calls RedMatch needs: create a checkout tied to an account, read a
// membership's live state, and cancel a membership. The API key never leaves
// the server.
import "server-only"

const API_BASE = "https://api.whop.com/api/v1"

export type WhopMembership = {
  id: string
  status: string
  cancel_at_period_end?: boolean | null
  current_period_end?: string | null
  expires_at?: string | null
  user_id?: string | null
  variant_id?: string | null
  metadata?: Record<string, unknown> | null
  manage_url?: string | null
}

export function hasWhopApiKey(): boolean {
  return !!process.env.WHOP_API_KEY?.trim()
}

async function whopRequest<T>(path: string, init?: { method?: string; body?: unknown }): Promise<T> {
  const key = process.env.WHOP_API_KEY?.trim()
  if (!key) throw new Error("WHOP_API_KEY manquante")

  const res = await fetch(`${API_BASE}${path}`, {
    method: init?.method ?? "GET",
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
    },
    body: init?.body === undefined ? undefined : JSON.stringify(init.body),
    cache: "no-store",
  })

  if (!res.ok) {
    const text = await res.text().catch(() => "")
    throw new Error(`Whop ${res.status}: ${text.slice(0, 200)}`)
  }
  return (await res.json()) as T
}

/**
 * Creates a one-time checkout for a plan, stamped with the RedMatch user id.
 * Whop copies this metadata onto the resulting membership and payments, which
 * is how the webhook maps a payment back to the exact account that paid.
 */
export async function createWhopCheckout(input: {
  variantId: string
  userId: string
  redirectUrl?: string
}): Promise<string> {
  const config = await whopRequest<{ purchase_url?: string }>("/checkout_configurations", {
    method: "POST",
    body: {
      variant_id: input.variantId,
      metadata: { user_id: input.userId },
      ...(input.redirectUrl ? { redirect_url: input.redirectUrl } : {}),
    },
  })
  if (!config.purchase_url) throw new Error("Whop n'a pas renvoyé de purchase_url")
  return config.purchase_url
}

export function retrieveWhopMembership(id: string): Promise<WhopMembership> {
  return whopRequest<WhopMembership>(`/memberships/${encodeURIComponent(id)}`)
}

/** Immediate cancellation: Whop revokes access now instead of at period end. */
export function cancelWhopMembership(id: string): Promise<WhopMembership> {
  return whopRequest<WhopMembership>(`/memberships/${encodeURIComponent(id)}/cancel`, {
    method: "POST",
    body: { cancel_at_period_end: false, reason: "Résiliation depuis RedMatch" },
  })
}
