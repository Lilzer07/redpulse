import { redirect } from "next/navigation"
import { headers } from "next/headers"
import { createClient } from "@/lib/supabase/server"
import { pricingPlans } from "@/lib/data"
import { createWhopCheckout, hasWhopApiKey } from "@/lib/whop/client"
import { logEvent } from "@/lib/logging"

export const dynamic = "force-dynamic"

/**
 * Server-side bridge to Whop checkout.
 *
 * Renders no UI: it resolves the signed-in user, creates a Whop checkout
 * stamped with that user's id (copied by Whop onto the membership), then
 * redirects. Access is granted only later, by the signed Whop webhook.
 * Anonymous visitors are sent to sign-up first, then to the plan picker.
 */
export default async function CheckoutPage({
  searchParams,
}: {
  searchParams: Promise<{ plan?: string }>
}) {
  const { plan } = await searchParams
  const target = pricingPlans.find((p) => p.id === plan)
  if (!target) redirect("/choose-plan")

  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()

  if (!user) redirect("/auth/sign-up?next=/choose-plan")

  let purchaseUrl: string | null = null
  if (hasWhopApiKey()) {
    const h = await headers()
    const host = h.get("x-forwarded-host") ?? h.get("host")
    const proto = h.get("x-forwarded-proto") ?? "https"
    try {
      purchaseUrl = await createWhopCheckout({
        variantId: target.whopPlanId,
        userId: user.id,
        ...(host ? { redirectUrl: `${proto}://${host}/dashboard` } : {}),
      })
    } catch (error) {
      logEvent("whop_checkout_failed", {
        userId: user.id,
        detail: error instanceof Error ? error.message.slice(0, 160) : "unknown",
      })
    }
  }

  // Fallback: the plain plan link, still tagged so the webhook can match it.
  if (!purchaseUrl) {
    const link = new URL(target.checkoutUrl)
    link.searchParams.set("metadata[user_id]", user.id)
    purchaseUrl = link.toString()
  }

  const url = new URL(purchaseUrl)
  if (user.email && !url.searchParams.has("email")) url.searchParams.set("email", user.email)
  redirect(url.toString())
}
