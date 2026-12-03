// Whop reconciliation: re-reads every stored membership from Whop and applies
// its true state (including ejecting unpaid members from the channel).
// Machine-only, protected by CRON_SECRET like the other machine routes.
import { NextResponse } from "next/server"

import { guardMachineRequest } from "@/lib/api/guard"
import { reconcileAllFromWhop } from "@/lib/whop/sync"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

async function handle(request: Request) {
  const guard = guardMachineRequest(request)
  if (!guard.ok) {
    return NextResponse.json({ error: guard.error }, { status: guard.status })
  }

  const result = await reconcileAllFromWhop()
  return NextResponse.json(result, { status: result.ok ? 200 : 500 })
}

export const GET = handle
export const POST = handle
