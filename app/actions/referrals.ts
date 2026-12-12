"use server"

import { createAdminClient } from "@/lib/supabase/admin"
import { getLocationId } from "@/lib/location"
import { requireAdmin } from "@/lib/auth-guard"
import { getMarketingSettings } from "@/app/actions/marketing-settings"

/**
 * Grants the referring customer their bonus credit once a referred
 * customer's first booking is paid. Called from createBooking (only when
 * that booking's customer has a referred_by_customer_id, i.e. they signed
 * up using someone's referral code). Respects the monthly cap so a tenant
 * can't be walked by one person spamming their own code to friends.
 */
export async function grantReferrerCredit(params: {
  locationId: string
  referrerCustomerId: string
  bookingId: string
}): Promise<void> {
  try {
    const settings = await getMarketingSettings(params.locationId)
    if (!settings.referralEnabled || settings.referralReferrerCreditCents <= 0) return

    const supabase = createAdminClient()

    // Enforce the monthly cap — sum referrer_bonus credits already granted
    // to this customer since the start of the current calendar month.
    const monthStart = new Date()
    monthStart.setDate(1)
    monthStart.setHours(0, 0, 0, 0)

    const { data: existingThisMonth } = await supabase
      .from("referral_credits")
      .select("amount_cents")
      .eq("customer_id", params.referrerCustomerId)
      .eq("reason", "referrer_bonus")
      .gte("created_at", monthStart.toISOString())

    const earnedThisMonth = (existingThisMonth ?? []).reduce((s, r) => s + r.amount_cents, 0)
    if (earnedThisMonth >= settings.referralMonthlyCapCents) return

    const grantCents = Math.min(settings.referralReferrerCreditCents, settings.referralMonthlyCapCents - earnedThisMonth)
    if (grantCents <= 0) return

    const expiresAt = new Date()
    expiresAt.setDate(expiresAt.getDate() + settings.referralCreditExpiresDays)

    await supabase.from("referral_credits").insert({
      location_id: params.locationId,
      customer_id: params.referrerCustomerId,
      amount_cents: grantCents,
      reason: "referrer_bonus",
      related_booking_id: params.bookingId,
      expires_at: expiresAt.toISOString(),
    })
  } catch (err) {
    console.error("[referrals] grantReferrerCredit failed:", err)
  }
}

export interface ReferralStats {
  totalReferrals: number
  totalCreditGrantedCents: number
  totalCreditRedeemedCents: number
  totalCreditOutstandingCents: number
}

export async function getReferralStats(): Promise<ReferralStats> {
  await requireAdmin()
  const [supabase, locationId] = [createAdminClient(), await getLocationId()]

  const [{ data: referredCustomers }, { data: credits }] = await Promise.all([
    supabase.from("customers").select("id").eq("location_id", locationId).not("referred_by_customer_id", "is", null),
    supabase.from("referral_credits").select("amount_cents, redeemed").eq("location_id", locationId).eq("reason", "referrer_bonus"),
  ])

  const granted = (credits ?? []).reduce((s, c) => s + c.amount_cents, 0)
  const redeemed = (credits ?? []).filter(c => c.redeemed).reduce((s, c) => s + c.amount_cents, 0)

  return {
    totalReferrals: referredCustomers?.length ?? 0,
    totalCreditGrantedCents: granted,
    totalCreditRedeemedCents: redeemed,
    totalCreditOutstandingCents: granted - redeemed,
  }
}

/** Sum of a customer's earned, unredeemed, unexpired referral credit — what they have available to spend. */
export async function getReferralCreditBalance(customerId: string): Promise<number> {
  const supabase = createAdminClient()
  const { data } = await supabase
    .from("referral_credits")
    .select("amount_cents, expires_at")
    .eq("customer_id", customerId)
    .eq("reason", "referrer_bonus")
    .eq("redeemed", false)

  const now = Date.now()
  return (data ?? [])
    .filter(r => !r.expires_at || new Date(r.expires_at).getTime() > now)
    .reduce((s, r) => s + r.amount_cents, 0)
}

// ── Account credit applied at checkout ──────────────────────────────────────
// Any unredeemed, unexpired row in referral_credits is spendable account credit
// (referrer bonuses AND manual win-back credits). The booking forms call
// getAccountCreditCents once the customer's email is known and show it as a
// line in the cart; redeemAccountCredit consumes it only after payment succeeds.
type CreditRow = { id: string; amount_cents: number; reason: string; expires_at: string | null; customer_id: string; location_id: string }

async function loadCreditRows(locationId: string, email: string): Promise<CreditRow[]> {
  const e = email.trim()
  if (!e || !e.includes("@")) return []
  const supabase = createAdminClient()
  const { data: customer } = await supabase
    .from("customers")
    .select("id")
    .eq("location_id", locationId)
    .ilike("email", e.replace(/[%_]/g, "\\$&"))
    .maybeSingle()
  if (!customer) return []
  const { data } = await supabase
    .from("referral_credits")
    .select("id, amount_cents, reason, expires_at, customer_id, location_id")
    .eq("customer_id", customer.id)
    .eq("location_id", locationId)
    .eq("redeemed", false)
    .order("created_at", { ascending: true })
  const now = Date.now()
  return ((data ?? []) as CreditRow[]).filter(r => !r.expires_at || new Date(r.expires_at).getTime() > now)
}

/** Spendable account credit (cents) for this email at the current location. */
export async function getAccountCreditCents(email: string | null | undefined): Promise<number> {
  try {
    if (!email) return 0
    const locationId = await getLocationId()
    const rows = await loadCreditRows(locationId, email)
    return rows.reduce((s, r) => s + r.amount_cents, 0)
  } catch (err) {
    console.error("[referrals] getAccountCreditCents failed:", err)
    return 0
  }
}

/**
 * Consumes up to amountCents of the customer's credit (oldest first), marks the
 * rows redeemed against the booking, and records the amount on the booking so
 * the final capture (capturePayment) can subtract it. Splits a row when only
 * part of it is needed so the remainder stays spendable.
 */
export async function redeemAccountCredit(params: {
  bookingId: string
  email: string
  amountCents: number
  locationId: string
}): Promise<{ appliedCents: number }> {
  const supabase = createAdminClient()
  const rows = await loadCreditRows(params.locationId, params.email)
  let remaining = params.amountCents
  let applied = 0

  for (const row of rows) {
    if (remaining <= 0) break
    if (row.amount_cents <= remaining) {
      const { error } = await supabase
        .from("referral_credits")
        .update({ redeemed: true, redeemed_booking_id: params.bookingId })
        .eq("id", row.id)
        .eq("redeemed", false)
      if (error) { console.error("[referrals] redeem row failed:", error.message); continue }
      remaining -= row.amount_cents
      applied += row.amount_cents
    } else {
      const { error } = await supabase
        .from("referral_credits")
        .update({ amount_cents: row.amount_cents - remaining })
        .eq("id", row.id)
        .eq("redeemed", false)
      if (error) { console.error("[referrals] split row failed:", error.message); continue }
      await supabase.from("referral_credits").insert({
        location_id: row.location_id,
        customer_id: row.customer_id,
        amount_cents: remaining,
        reason: row.reason,
        expires_at: row.expires_at,
        redeemed: true,
        redeemed_booking_id: params.bookingId,
      })
      applied += remaining
      remaining = 0
    }
  }

  if (applied > 0) {
    await supabase.from("bookings").update({ account_credit_cents: applied }).eq("id", params.bookingId)
    await supabase.from("order_events").insert({
      booking_id: params.bookingId,
      event_type: "account_credit_applied",
      notes: `Account credit applied at checkout: $${(applied / 100).toFixed(2)}`,
      created_by: "system",
    })
  }
  return { appliedCents: applied }
}
