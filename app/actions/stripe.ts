"use server"

import { stripe } from "@/lib/stripe"
import { createAdminClient } from "@/lib/supabase/admin"
import { createBooking } from "./bookings"
import { createSubscription } from "./subscriptions"
import { signRecurringCancelToken } from "@/lib/recurring-cancel-token"
import { sendBookingConfirmationEmail, sendAdminNewOrderEmail } from "@/lib/email"
import { getLocationId } from "@/lib/location"
import { getConnectStatusForLocation, isCheckoutBlockedByConnectRequirement, directChargeAccountFor, acctOpts } from "@/lib/stripe-connect"
import { recordCheckoutAttempt, markCheckoutAttemptSucceeded, claimCheckoutAttempt } from "./checkout-attempts"
import { createGiftCardFromPurchase, redeemGiftCard } from "./gift-cards"
import { getAccountCreditCents, redeemAccountCredit } from "./referrals"

// LEGACY destination-charge routing. The consumer booking flow now uses
// direct charges instead (see directChargeAccountFor in lib/stripe-connect.ts).
// This remains only for the flows whose Stripe Customer and saved card still
// live on the PLATFORM account — commercial accounts today — where a direct
// charge would fail with "No such customer". Migrating those is phase 2; until
// then they keep working exactly as they always have.
async function connectDestinationFor(locationId: string): Promise<string | undefined> {
  try {
    const { status, accountId } = await getConnectStatusForLocation(locationId)
    return status === "active" && accountId ? accountId : undefined
  } catch {
    return undefined
  }
}

// ── Checkout session ──────────────────────────────────────────────────────────
// amountCents: the pre-auth ceiling (already includes 25% buffer for wash-fold)
// manualCapture: if true, only authorizes — you must call capturePayment() later
export async function startCheckoutSession(
  amountCents: number,
  label: string,
  metadata?: Record<string, string>,
  manualCapture = false
) {
  const locationId = await getLocationId()

  // Tenants past their grandfather window must finish their own Stripe
  // onboarding before this site can take a real charge — see
  // lib/stripe-connect.ts. Returns a typed error instead of throwing so the
  // Checkout component can show a friendly message rather than a crash.
  if (await isCheckoutBlockedByConnectRequirement(locationId)) {
    return {
      error: "This business hasn't finished setting up online payments yet. Please check back soon, or contact them directly to book.",
    }
  }

  // Auto-applied account credit rides in the gift-card slot under the
  // sentinel code ACCOUNT-CREDIT. Re-check it server-side so a tampered amount
  // can never discount more than the customer's real unredeemed credit.
  if (metadata?.giftCardCode === "ACCOUNT-CREDIT") {
    const requested = parseInt(metadata.giftCardDiscountCents ?? "0") || 0
    const available = await getAccountCreditCents(metadata.customerEmail)
    if (requested > available) {
      return { error: "Your account credit is no longer available. Please refresh the page and try again." }
    }
  }

  // Direct charge: the session, its PaymentIntent, and the card saved from it
  // all live on the tenant's own connected account. null for a tenant still on
  // the shared platform account.
  const acct = await directChargeAccountFor(locationId)

  const session = await stripe.checkout.sessions.create({
    ui_mode: "embedded",
    redirect_on_completion: "never",
    line_items: [
      {
        price_data: {
          currency: "usd",
          product_data: { name: label },
          unit_amount: amountCents,
        },
        quantity: 1,
      },
    ],
    mode: "payment",
    payment_intent_data: {
      ...(manualCapture ? { capture_method: "manual" } : {}),
      setup_future_usage: "off_session",
    },
    // locationId is stamped into metadata so the booking can be attributed to
    // the right tenant when this session is completed from a webhook, where
    // there is no request hostname for getLocationId() to resolve from — that
    // path used to silently fall back to Orlando for every tenant.
    metadata: { ...(metadata ?? {}), locationId },
  }, acctOpts(acct))

  // Record this attempt the moment the customer reaches checkout — before
  // they've necessarily paid. Without this, a declined card or an abandoned
  // checkout leaves zero trace anywhere (no booking is created until payment
  // succeeds), so staff have no way to follow up on an order the customer
  // clearly intended to place. Never blocks checkout on failure.
  recordCheckoutAttempt({
    stripeCheckoutSessionId: session.id,
    stripePaymentIntentId: typeof session.payment_intent === "string" ? session.payment_intent : null,
    amountCents,
    metadata: metadata ?? {},
  })

  return { clientSecret: session.client_secret!, sessionId: session.id }
}

// Lightweight pre-check so the Checkout component can avoid ever mounting the
// embedded Stripe form when the tenant hasn't finished Connect onboarding —
// startCheckoutSession itself also re-checks (defense in depth), but that
// would mean creating a real Stripe Checkout Session just to reject it.
export async function checkCheckoutAllowed(): Promise<boolean> {
  const locationId = await getLocationId()
  return !(await isCheckoutBlockedByConnectRequirement(locationId))
}

// Everything the embedded checkout component needs BEFORE it mounts.
//
// stripeAccountId matters: a Checkout Session created on a connected account
// (a direct charge) can only be rendered by a Stripe.js instance initialised
// with that same account — loadStripe(pk, { stripeAccount }). Mounting the
// default platform-scoped instance against a connected-account client secret
// fails outright, so the component has to know the account before it renders,
// not when it fetches the client secret.
export async function getCheckoutContext(): Promise<{ allowed: boolean; stripeAccountId: string | null }> {
  const locationId = await getLocationId()
  const [blocked, stripeAccountId] = await Promise.all([
    isCheckoutBlockedByConnectRequirement(locationId),
    directChargeAccountFor(locationId),
  ])
  return { allowed: !blocked, stripeAccountId }
}

// ── Capture actual payment after weight is confirmed ──────────────────────────
// If actual amount exceeds the pre-auth ceiling, the overage is charged
// immediately to the saved payment method as a second PaymentIntent.
export async function capturePayment(bookingId: string) {
  const supabase = createAdminClient()
  const { data: booking } = await supabase
    .from("bookings")
    .select("stripe_payment_intent_id, customer_final_cents, pre_auth_cents, stripe_customer_id, stripe_payment_method_id, actual_weight_lbs, customer_email, location_id, account_credit_cents")
    .eq("id", bookingId)
    .single()

  if (!booking?.stripe_payment_intent_id) {
    throw new Error("No payment intent found for booking")
  }

  const finalCents   = booking.customer_final_cents
  if (!finalCents) throw new Error("No final amount set — enter weight first")

  // Account credit applied at checkout (see redeemAccountCredit) comes off what
  // the customer owes. The pre-auth ceiling was already reduced by the same
  // amount in the booking form, so only the final figure needs adjusting here.
  const accountCredit = booking.account_credit_cents ?? 0
  const dueCents     = accountCredit > 0 ? Math.max(50, finalCents - accountCredit) : finalCents

  const preAuth      = booking.pre_auth_cents ?? dueCents
  const captureAmt   = Math.min(dueCents, preAuth)
  const overageCents = Math.max(0, dueCents - preAuth)

  // The PaymentIntent lives wherever the checkout session created it — on the
  // tenant's connected account for a direct charge, on the platform otherwise.
  // Every call below has to use the same scope or Stripe returns "No such
  // payment_intent".
  const acct = booking.location_id ? await directChargeAccountFor(booking.location_id) : null
  const opts = acctOpts(acct)

  // Capture the pre-authorized amount (or the full amount if within ceiling)
  await stripe.paymentIntents.capture(booking.stripe_payment_intent_id, {
    amount_to_capture: captureAmt,
  }, opts)

  await supabase
    .from("bookings")
    .update({ payment_status: "captured" })
    .eq("id", bookingId)

  // ── Increment monthly plan usage ────────────────────────────────────────────
  // Only increments when the booking is explicitly linked to a plan subscription
  // via plan_subscription_id — prevents one-time bookings from the same email
  // from polluting the monthly cycle counter.
  if (booking.actual_weight_lbs && booking.plan_subscription_id) {
    try {
      const { data: planSub } = await supabase
        .from("subscriptions")
        .select("id, lbs_used_this_cycle")
        .eq("id", booking.plan_subscription_id)
        .eq("subscription_type", "monthly_plan")
        .eq("status", "active")
        .single()

      if (planSub) {
        const newLbs = (planSub.lbs_used_this_cycle ?? 0) + booking.actual_weight_lbs
        await supabase
          .from("subscriptions")
          .update({ lbs_used_this_cycle: newLbs })
          .eq("id", planSub.id)
        console.log(`[stripe] Plan usage updated: ${newLbs} lbs (added ${booking.actual_weight_lbs} lbs) — sub ${planSub.id}`)
      }
    } catch {
      // Non-fatal: don't block payment capture if usage tracking fails
    }
  }

  // ── Charge the overage if actual weight blew past the pre-auth buffer ──
  if (overageCents > 0) {
    // Every order goes through Stripe checkout, so a card is always on file.
    // Use stored PM if available; otherwise retrieve it from the original PI.
    let pmId = booking.stripe_payment_method_id
    let customerId = booking.stripe_customer_id

    if (!pmId) {
      const originalPI = await stripe.paymentIntents.retrieve(
        booking.stripe_payment_intent_id,
        { expand: ["payment_method"] },
        opts
      )
      pmId = typeof originalPI.payment_method === "string"
        ? originalPI.payment_method
        : (originalPI.payment_method as { id: string } | null)?.id ?? null

      // Checkout (setup_future_usage: off_session) already attached this card to a
      // Stripe Customer. Reuse that customer: creating a new one with the same card
      // fails with "payment method has already been attached to a customer", which
      // used to abort the overage charge before anything was recorded (order 144280).
      const piCustomer = typeof originalPI.customer === "string"
        ? originalPI.customer
        : (originalPI.customer as { id: string } | null)?.id ?? null
      const pmObj = typeof originalPI.payment_method === "object"
        ? (originalPI.payment_method as { customer?: string | { id: string } | null } | null)
        : null
      const pmCustomer = pmObj?.customer
        ? (typeof pmObj.customer === "string" ? pmObj.customer : pmObj.customer.id)
        : null
      if (!customerId) customerId = piCustomer ?? pmCustomer
      if (pmId && customerId) {
        await supabase.from("bookings").update({
          stripe_customer_id:       customerId,
          stripe_payment_method_id: pmId,
        }).eq("id", bookingId)
      }

      // Only if the card truly has no customer yet: create one and attach it now
      if (pmId && !customerId) {
        try {
          const { data: bkMeta } = await supabase
            .from("bookings")
            .select("customer_name, customer_email")
            .eq("id", bookingId)
            .single()
          const cust = await stripe.customers.create({
            name:           bkMeta?.customer_name ?? undefined,
            email:          bkMeta?.customer_email ?? undefined,
            payment_method: pmId,
          }, opts)
          customerId = cust.id
          await supabase.from("bookings").update({
            stripe_customer_id:       customerId,
            stripe_payment_method_id: pmId,
          }).eq("id", bookingId)
        } catch (err) {
          // Record the failure on the booking so an unpaid overage is visible,
          // instead of silently losing it.
          console.error("[stripe] Could not set up customer for overage charge:", err)
          await supabase.from("bookings").update({
            overage_cents:  overageCents,
            overage_status: "failed",
          }).eq("id", bookingId)
          return { captured: captureAmt, overageCents }
        }
      }
    }

    if (!pmId) {
      // Should never happen — every booking has a Stripe PaymentIntent with a card
      throw new Error(`[stripe] No payment method found for booking ${bookingId} — cannot charge overage`)
    }

    try {
      const overagePI = await stripe.paymentIntents.create({
        amount:         overageCents,
        currency:       "usd",
        customer:       customerId ?? undefined,
        payment_method: pmId,
        confirm:        true,
        off_session:    true,
        description:    `Weight overage charge — booking ${bookingId}`,
        metadata:       { bookingId, type: "weight_overage" },
      }, opts)

      await supabase.from("bookings").update({
        overage_cents:             overageCents,
        overage_payment_intent_id: overagePI.id,
        overage_status:            overagePI.status === "succeeded" ? "charged" : "pending",
      }).eq("id", bookingId)

      console.log(`[stripe] Overage $${(overageCents / 100).toFixed(2)} charged — PI ${overagePI.id}`)
    } catch (err) {
      console.error("[stripe] Overage charge failed:", err)
      await supabase.from("bookings").update({
        overage_cents:  overageCents,
        overage_status: "failed",
      }).eq("id", bookingId)
    }
  }

  return { captured: captureAmt, overageCents }
}

// ── Release an uncaptured pre-authorization ─────────────────────────────────
// Cancels the PaymentIntent outright instead of capturing it -- for an order
// that's been cancelled before weight was ever entered (e.g. the pickup
// never happened), the original pre-auth hold has nothing to capture against
// and would otherwise just sit on the customer's card until it expires on
// its own in ~5-7 days. Safe to call on a PI that's already been captured,
// canceled, or doesn't support cancellation -- those just return the
// existing state rather than throwing, since "already resolved" isn't an
// error here.
export async function releasePreAuth(bookingId: string): Promise<{ success?: boolean; alreadyResolved?: boolean; error?: string }> {
  const supabase = createAdminClient()
  const { data: booking } = await supabase
    .from("bookings")
    .select("stripe_payment_intent_id, payment_status, location_id")
    .eq("id", bookingId)
    .single()

  if (!booking?.stripe_payment_intent_id) {
    return { error: "No payment intent found for this booking" }
  }
  if (booking.payment_status === "captured" || booking.payment_status === "paid") {
    return { error: "This payment was already captured/charged — there's no pre-authorization left to release." }
  }

  const acct = booking.location_id ? await directChargeAccountFor(booking.location_id) : null
  const opts = acctOpts(acct)

  try {
    await stripe.paymentIntents.cancel(booking.stripe_payment_intent_id, undefined, opts)
    await supabase.from("bookings").update({ payment_status: "released" }).eq("id", bookingId)
    return { success: true }
  } catch (err) {
    // Stripe throws if the PI is already in a terminal state (succeeded,
    // already canceled) -- treat that as "nothing left to do" rather than
    // a failure the admin needs to act on.
    const message = err instanceof Error ? err.message : "Release failed"
    if (/already been captured|already canceled|no longer cancelable/i.test(message)) {
      await supabase.from("bookings").update({ payment_status: "released" }).eq("id", bookingId)
      return { success: true, alreadyResolved: true }
    }
    console.error("[stripe] releasePreAuth failed:", err)
    return { error: message }
  }
}

// ── Charge a commercial account's saved card at weigh-in ─────────────────────
// Commercial pay-at-time-of-service orders never get a consumer-style
// pre-auth at booking time (there's no checkout session) — the entire
// customer_final_cents amount is charged off-session against the account's
// saved card the moment weight is entered. Mirrors the overage-charge shape
// in capturePayment() above, but for the full amount instead of just the
// portion past a pre-auth ceiling. Failures are surfaced (not swallowed) via
// the returned {error} so the operator UI can show it instead of silently
// leaving the order unpaid — see the storage-space silent-failure lesson.
export async function chargeCommercialAccountOrder(bookingId: string): Promise<{ success?: boolean; error?: string }> {
  const supabase = createAdminClient()
  const { data: booking } = await supabase
    .from("bookings")
    .select("commercial_account_id, customer_final_cents, location_id")
    .eq("id", bookingId)
    .single()

  if (!booking?.commercial_account_id) return { error: "Booking is not linked to a commercial account" }

  const finalCents = booking.customer_final_cents
  if (!finalCents) return { error: "No final amount set — enter weight first" }

  const { data: account } = await supabase
    .from("commercial_accounts")
    .select("id, business_name, stripe_customer_id, stripe_payment_method_id")
    .eq("id", booking.commercial_account_id)
    .single()

  if (!account?.stripe_customer_id || !account?.stripe_payment_method_id) {
    return { error: `${account?.business_name ?? "This commercial account"} has no payment method on file yet — add a card before charging.` }
  }

  try {
    // Still a destination charge, deliberately: a commercial account's Stripe
    // Customer and saved card are created on the PLATFORM account in
    // app/actions/commercial-accounts.ts, and a direct charge on the tenant's
    // account cannot see them. Moving commercial billing to direct charges
    // means migrating that card-on-file flow too — phase 2.
    const destination = booking.location_id ? await connectDestinationFor(booking.location_id) : undefined

    const pi = await stripe.paymentIntents.create({
      amount: finalCents,
      currency: "usd",
      customer: account.stripe_customer_id,
      payment_method: account.stripe_payment_method_id,
      confirm: true,
      off_session: true,
      description: `Commercial order charge — ${account.business_name} — booking ${bookingId}`,
      metadata: { bookingId, commercialAccountId: account.id, type: "commercial_pay_at_service" },
      ...(destination ? { transfer_data: { destination } } : {}),
    })

    await supabase.from("bookings").update({
      stripe_payment_intent_id: pi.id,
      payment_status: pi.status === "succeeded" ? "captured" : "pending",
    }).eq("id", bookingId)

    if (pi.status !== "succeeded") {
      return { error: `Charge did not complete — Stripe status: ${pi.status}` }
    }
    return { success: true }
  } catch (err) {
    console.error("[stripe] chargeCommercialAccountOrder failed:", err)
    await supabase.from("bookings").update({ payment_status: "failed" }).eq("id", bookingId)
    return { error: err instanceof Error ? err.message : "Charge failed" }
  }
}

// ── Charge a residential weekly/biweekly subscriber's saved card at weigh-in ─
// The FIRST pickup of a per-pickup subscription is paid the normal consumer
// way (pre-auth at checkout, captured here via capturePayment). Every pickup
// after that is auto-generated by the recurring engine (see
// app/actions/recurring-engine.ts) with no checkout session at all — so it
// has no stripe_payment_intent_id yet. This charges the subscription's saved
// card off-session for the full amount, the moment weight is entered.
// Mirrors chargeCommercialAccountOrder's shape exactly.
export async function chargeSubscriptionOrder(bookingId: string): Promise<{ success?: boolean; error?: string }> {
  const supabase = createAdminClient()
  const { data: booking } = await supabase
    .from("bookings")
    .select("recurring_subscription_id, customer_final_cents, location_id")
    .eq("id", bookingId)
    .single()

  if (!booking?.recurring_subscription_id) return { error: "Booking is not linked to a subscription" }

  const finalCents = booking.customer_final_cents
  if (!finalCents) return { error: "No final amount set — enter weight first" }

  const { data: sub } = await supabase
    .from("subscriptions")
    .select("id, customer_name, stripe_customer_id, stripe_payment_method_id")
    .eq("id", booking.recurring_subscription_id)
    .single()

  if (!sub?.stripe_customer_id || !sub?.stripe_payment_method_id) {
    return { error: `${sub?.customer_name ?? "This subscriber"} has no payment method on file — cannot charge.` }
  }

  try {
    // Direct charge — the subscriber's Customer and saved card were created on
    // this same connected account when their first order checked out (see
    // createSubscription in app/actions/subscriptions.ts).
    const acct = booking.location_id ? await directChargeAccountFor(booking.location_id) : null

    const pi = await stripe.paymentIntents.create({
      amount: finalCents,
      currency: "usd",
      customer: sub.stripe_customer_id,
      payment_method: sub.stripe_payment_method_id,
      confirm: true,
      off_session: true,
      description: `Recurring subscription order charge — ${sub.customer_name} — booking ${bookingId}`,
      metadata: { bookingId, subscriptionId: sub.id, type: "subscription_pay_at_service" },
    }, acctOpts(acct))

    await supabase.from("bookings").update({
      stripe_payment_intent_id: pi.id,
      payment_status: pi.status === "succeeded" ? "captured" : "pending",
    }).eq("id", bookingId)

    if (pi.status !== "succeeded") {
      return { error: `Charge did not complete — Stripe status: ${pi.status}` }
    }
    return { success: true }
  } catch (err) {
    console.error("[stripe] chargeSubscriptionOrder failed:", err)
    await supabase.from("bookings").update({ payment_status: "failed" }).eq("id", bookingId)
    return { error: err instanceof Error ? err.message : "Charge failed" }
  }
}

// ── Charge the hanger add-on after folding/finishing ──────────────────────────
// Hangers are only known once the operator counts them at the folding step —
// almost always after the main weight-based charge has already been
// captured (capturePayment / chargeCommercialAccountOrder /
// chargeSubscriptionOrder). So this is always a second, separate
// PaymentIntent against whatever card is already saved on the booking,
// never a modification of the original charge. Mirrors the overage-charge
// shape in capturePayment() above almost exactly.
export async function chargeHangerAddon(bookingId: string): Promise<{ success?: boolean; error?: string }> {
  const supabase = createAdminClient()
  const { data: booking } = await supabase
    .from("bookings")
    .select("hanger_charge_cents, hanger_charge_status, stripe_customer_id, stripe_payment_method_id, stripe_payment_intent_id, location_id, customer_name, customer_email, commercial_account_id")
    .eq("id", bookingId)
    .single()

  if (!booking) return { error: "Order not found" }
  if (booking.hanger_charge_status === "charged") return { success: true } // already charged — idempotent

  const chargeCents = booking.hanger_charge_cents
  if (!chargeCents || chargeCents <= 0) return { error: "No hanger charge amount set" }

  // Commercial accounts keep their saved card on the platform account
  // (see chargeCommercialAccountOrder above) — a direct charge on the
  // tenant's connected account cannot see it.
  let pmId = booking.stripe_payment_method_id
  let customerId = booking.stripe_customer_id
  let opts: { stripeAccount: string } | undefined

  if (booking.commercial_account_id) {
    const { data: account } = await supabase
      .from("commercial_accounts")
      .select("stripe_customer_id, stripe_payment_method_id, business_name")
      .eq("id", booking.commercial_account_id)
      .single()
    pmId = account?.stripe_payment_method_id ?? null
    customerId = account?.stripe_customer_id ?? null
    const destination = booking.location_id ? await connectDestinationFor(booking.location_id) : undefined
    opts = undefined // destination charge stays on the platform account
    if (!pmId || !customerId) {
      return { error: `${account?.business_name ?? "This commercial account"} has no payment method on file — cannot charge for hangers.` }
    }

    try {
      const pi = await stripe.paymentIntents.create({
        amount: chargeCents,
        currency: "usd",
        customer: customerId,
        payment_method: pmId,
        confirm: true,
        off_session: true,
        description: `Hanger charge — ${account?.business_name ?? ""} — booking ${bookingId}`,
        metadata: { bookingId, type: "hanger_addon" },
        ...(destination ? { transfer_data: { destination } } : {}),
      })
      await supabase.from("bookings").update({
        hanger_payment_intent_id: pi.id,
        hanger_charge_status: pi.status === "succeeded" ? "charged" : "failed",
      }).eq("id", bookingId)
      if (pi.status !== "succeeded") return { error: `Charge did not complete — Stripe status: ${pi.status}` }
      return { success: true }
    } catch (err) {
      console.error("[stripe] chargeHangerAddon (commercial) failed:", err)
      await supabase.from("bookings").update({ hanger_charge_status: "failed" }).eq("id", bookingId)
      return { error: err instanceof Error ? err.message : "Charge failed" }
    }
  }

  // Consumer / subscription bookings: same account scope as the original
  // charge (direct charge on the tenant's connected account).
  const acct = booking.location_id ? await directChargeAccountFor(booking.location_id) : null
  opts = acctOpts(acct)

  if (!pmId && booking.stripe_payment_intent_id) {
    const originalPI = await stripe.paymentIntents.retrieve(
      booking.stripe_payment_intent_id,
      { expand: ["payment_method"] },
      opts,
    )
    pmId = typeof originalPI.payment_method === "string"
      ? originalPI.payment_method
      : (originalPI.payment_method as { id: string } | null)?.id ?? null
  }

  if (!pmId) return { error: "No payment method on file for this order — cannot charge for hangers." }

  if (pmId && !customerId) {
    const cust = await stripe.customers.create({
      name: booking.customer_name ?? undefined,
      email: booking.customer_email ?? undefined,
      payment_method: pmId,
    }, opts)
    customerId = cust.id
    await supabase.from("bookings").update({
      stripe_customer_id: customerId,
      stripe_payment_method_id: pmId,
    }).eq("id", bookingId)
  }

  try {
    const pi = await stripe.paymentIntents.create({
      amount: chargeCents,
      currency: "usd",
      customer: customerId ?? undefined,
      payment_method: pmId,
      confirm: true,
      off_session: true,
      description: `Hanger charge — booking ${bookingId}`,
      metadata: { bookingId, type: "hanger_addon" },
    }, opts)

    await supabase.from("bookings").update({
      hanger_payment_intent_id: pi.id,
      hanger_charge_status: pi.status === "succeeded" ? "charged" : "failed",
    }).eq("id", bookingId)

    if (pi.status !== "succeeded") return { error: `Charge did not complete — Stripe status: ${pi.status}` }
    return { success: true }
  } catch (err) {
    console.error("[stripe] chargeHangerAddon failed:", err)
    await supabase.from("bookings").update({ hanger_charge_status: "failed" }).eq("id", bookingId)
    return { error: err instanceof Error ? err.message : "Charge failed" }
  }
}

// ── Save payment method after checkout completes ──────────────────────────────
// Called inside handleSuccessfulPayment to persist the card for future charges.
async function saveBookingPaymentMethod(
  bookingId: string,
  paymentIntentId: string,
  customerName: string,
  customerEmail?: string,
  stripeAccountId?: string | null,
) {
  try {
    // The Customer must be created on the same account as the PaymentIntent,
    // or the saved card can never be charged again — a platform Customer is
    // simply not visible to a direct charge on the tenant's account.
    const opts = acctOpts(stripeAccountId)

    const pi = await stripe.paymentIntents.retrieve(paymentIntentId, {
      expand: ["payment_method"],
    }, opts)
    const pmId = typeof pi.payment_method === "string" ? pi.payment_method : pi.payment_method?.id
    if (!pmId) return

    // Create or reuse a Stripe Customer so the card can be charged off-session
    const customer = await stripe.customers.create({
      name:           customerName,
      email:          customerEmail ?? undefined,
      payment_method: pmId,
    }, opts)
    await stripe.paymentMethods.attach(pmId, { customer: customer.id }, opts).catch(() => {/* already attached */})

    const supabase = createAdminClient()
    await supabase.from("bookings").update({
      stripe_customer_id:       customer.id,
      stripe_payment_method_id: pmId,
    }).eq("id", bookingId)
  } catch (err) {
    console.error("[stripe] saveBookingPaymentMethod failed:", err)
  }
}

// ── Handle completed Stripe checkout ─────────────────────────────────────────
export async function handleSuccessfulPayment(sessionId: string, stripeAccountId?: string | null) {
  try {
    // Which Stripe account owns this session. The Connect webhook passes
    // event.account explicitly; the client-side onComplete path resolves it
    // from the tenant whose site the customer is on. Everything read or
    // created below has to use the same scope.
    const acct = stripeAccountId ?? await directChargeAccountFor(await getLocationId())
    const opts = acctOpts(acct)
    // Idempotency guard — this is triggered by Stripe Embedded Checkout's
    // client-side onComplete callback (see components/checkout.tsx), which
    // has no built-in dedup: a re-render, flaky network retry, or a customer
    // re-triggering completion could call this twice for the same session.
    // Without this, a second call would create a duplicate booking,
    // re-redeem an applied gift card (double-spending its balance), and
    // re-create a recurring subscription.
    //
    // This used to be a plain read-then-branch on checkout_attempts.status,
    // which had a race: two near-simultaneous calls could both read
    // "pending" before either one's later write of "succeeded" landed, and
    // both would proceed to create a booking. That's exactly what happened
    // on 2026-08-09 (order 415087/278317 — same payment_intent, two booking
    // rows 0.35s apart). claimCheckoutAttempt() closes the gap with an
    // atomic `UPDATE ... WHERE status = 'pending'` — only one concurrent
    // caller can ever win that race.
    const adminSupabase = createAdminClient()
    const claim = await claimCheckoutAttempt(sessionId)

    if (claim.outcome === "already-succeeded") {
      if (claim.bookingId) {
        return { success: true, bookingId: claim.bookingId }
      }
      // Gift-card purchases succeed without a booking_id -- look up the
      // card issued for this exact session instead of re-creating one.
      const { data: card } = await adminSupabase
        .from("gift_cards")
        .select("code")
        .eq("stripe_checkout_session_id", sessionId)
        .maybeSingle()
      return { success: true, giftCardCode: card?.code }
    }

    if (claim.outcome === "in-progress") {
      // Another concurrent call already claimed this session and is in the
      // middle of creating the booking — don't create a second one. The
      // caller (client onComplete handler) can safely treat this as success;
      // the winning call's booking is what the customer will see.
      return { success: true }
    }
    // "not-found" falls through and is handled the same as "claimed" below —
    // this preserves prior behavior for any session whose recordCheckoutAttempt
    // insert hasn't landed yet (or failed silently, as that function does).

    // NOTE: `payment_intent_data` (where capture_method: "manual" was set) is
    // an input-only param on session CREATE — it is never echoed back on
    // retrieve, so checking it here always evaluated to undefined and
    // `isManual` was always false. For manual-capture (pre-auth) sessions,
    // Stripe also never sets session.payment_status to "paid" — it stays
    // "unpaid" until the PaymentIntent is actually captured later at
    // weigh-in. Combined, the old condition below was always false for every
    // manual-capture booking, so this function silently skipped creating the
    // booking entirely while still returning { success: true } — the
    // customer saw "Payment authorized!" for an order that was never saved.
    // Fix: expand the actual PaymentIntent and check ITS status —
    // "requires_capture" is what a successful manual-capture authorization
    // looks like; "succeeded" covers normal auto-capture payments.
    const session = await stripe.checkout.sessions.retrieve(sessionId, { expand: ["payment_intent"] }, opts)
    const pi = typeof session.payment_intent === "object" ? session.payment_intent : null
    const isManual = pi?.capture_method === "manual"
    const paymentConfirmed =
      session.payment_status === "paid" ||
      pi?.status === "requires_capture" ||
      pi?.status === "succeeded"

    if (paymentConfirmed && session.metadata) {
      const meta = session.metadata

      // ── Gift card purchase — a completely separate flow from booking
      // checkout. No booking is created; instead a gift_cards row is issued
      // and delivered by email. Bail out early so the booking-creation logic
      // below never runs for these sessions. ──────────────────────────────
      if (meta.type === "gift_card") {
        const result = await createGiftCardFromPurchase({
          amountCents:      session.amount_total ?? 0,
          purchaserName:    meta.purchaserName || undefined,
          purchaserEmail:   meta.purchaserEmail || undefined,
          recipientName:    meta.recipientName || undefined,
          recipientEmail:   meta.recipientEmail || undefined,
          message:          meta.message || undefined,
          stripeCheckoutSessionId: sessionId,
        })
        // Mark the funnel attempt as succeeded without a booking_id — gift
        // card purchases never create a booking, so there's nothing to link.
        await createAdminClient()
          .from("checkout_attempts")
          .update({ status: "succeeded", updated_at: new Date().toISOString() })
          .eq("stripe_checkout_session_id", sessionId)
        if ("error" in result) return { success: false, error: result.error }
        return { success: true, giftCardCode: result.code }
      }

      const preAuthCents  = session.amount_total ?? 0
      const frequency     = meta.subscriptionFrequency ?? "one_time"
      const paymentIntent = pi?.id ?? (session.payment_intent as string)

      const booking = await createBooking({
        // Stamped into metadata at session creation. Without it this falls back
        // to getLocationId(), which in a webhook has no hostname to resolve
        // from and silently returns Orlando — mis-filing another tenant's order.
        locationId:      meta.locationId || undefined,
        customerName:    meta.customerName,
        customerEmail:   meta.customerEmail,
        customerPhone:   meta.customerPhone,
        customerAddress: meta.address,
        pickupDate:      meta.pickupDate,
        pickupTimeWindow:   meta.pickupTimeWindow,
        deliveryDate:    meta.deliveryDate,
        deliveryTimeWindow: meta.deliveryTimeWindow,
        numComforters:   parseInt(meta.numComforters ?? meta.quantity ?? "1"),
        totalAmount:     preAuthCents,
        stripePaymentIntentId: paymentIntent,
        serviceType:     (meta.serviceType as "comforter_wash" | "wash_fold" | "wash_only") ?? "comforter_wash",
        pounds:          meta.pounds ? parseFloat(meta.pounds) : undefined,
        numBags:         meta.numBags ? parseInt(meta.numBags) : undefined,
        bagSelection:    meta.bagSelection ? JSON.parse(meta.bagSelection) : undefined,
        washOnlyBagSelection: meta.washOnlyBagSelection ? JSON.parse(meta.washOnlyBagSelection) : undefined,
        preAuthCents,
        isManualCapture: isManual,
        subscriptionFrequency: frequency,
        pricePerLbCents: meta.pricePerLbCents ? parseInt(meta.pricePerLbCents) : undefined,
        promoCode:           meta.promoCode ?? undefined,
        promoDiscountCents:  meta.promoDiscountCents ? parseInt(meta.promoDiscountCents) : undefined,
        tipCents:            meta.tipCents ? parseInt(meta.tipCents) : undefined,
        deliveryFeeCents:    meta.deliveryFeeCents ? parseInt(meta.deliveryFeeCents) : undefined,
        sameDay:             meta.sameDay === "true",
        sameDayFeeCents:     meta.sameDayFeeCents ? parseInt(meta.sameDayFeeCents) : undefined,
        deliveryAddress:     meta.deliveryAddress ?? undefined,
        detergent:           meta.detergent ?? undefined,
        extras:              meta.extras ?? undefined,
        comforterSizes:      meta.comforterSizes ?? undefined,
        specialInstructions: meta.specialInstructions ?? undefined,
        hangerItemsNote:     meta.hangerItemsNote ?? undefined,
        smsConsent:          meta.smsConsent === "true",
      })

      // ── Save payment method for future overage charges ──────────────────────
      if (booking?.id) {
        saveBookingPaymentMethod(booking.id, paymentIntent, meta.customerName ?? "", meta.customerEmail, acct).catch(
          err => console.error("[stripe] saveBookingPaymentMethod failed:", err)
        )
        markCheckoutAttemptSucceeded(sessionId, booking.id).catch(
          err => console.error("[stripe] markCheckoutAttemptSucceeded failed:", err)
        )

        // ── Redeem any gift card applied at checkout — only now that payment
        // has actually succeeded, never at quote time in the booking form. ──
        if (meta.giftCardCode === "ACCOUNT-CREDIT" && meta.giftCardDiscountCents) {
          // Awaited on purpose: on serverless the instance can freeze as soon as this
          // function returns, and a fire-and-forget call stopped after marking the
          // credit redeemed but before recording it on the booking, so the final
          // capture charged the customer the full price.
          try {
            await redeemAccountCredit({
              bookingId: booking.id,
              email: meta.customerEmail ?? "",
              amountCents: parseInt(meta.giftCardDiscountCents),
              locationId: meta.locationId || (await getLocationId()),
            })
          } catch (err) {
            console.error("[stripe] redeemAccountCredit failed:", err)
          }
        } else if (meta.giftCardCode && meta.giftCardDiscountCents) {
          redeemGiftCard(meta.giftCardCode, parseInt(meta.giftCardDiscountCents), booking.id).catch(
            err => console.error("[stripe] redeemGiftCard failed:", err)
          )
        }
      }

      // ── If this is a recurring booking, create Stripe Customer + subscription ──
      if (frequency !== "one_time" && meta.recurringPickupDay && booking?.id) {
        await createSubscription({
          bookingId:             booking.id,
          customerName:          meta.customerName,
          customerEmail:         meta.customerEmail,
          customerPhone:         meta.customerPhone,
          customerAddress:       meta.address,
          frequency:             frequency as "weekly" | "biweekly",
          pickupDayOfWeek:       meta.recurringPickupDay,
          pickupTimeWindow:      meta.recurringPickupTime ?? meta.pickupTimeWindow,
          deliveryDayOfWeek:     meta.recurringDeliveryDay,
          deliveryTimeWindow:    meta.recurringDeliveryTime ?? meta.deliveryTimeWindow,
          pricePerLbCents:       meta.pricePerLbCents ? parseInt(meta.pricePerLbCents) : 225,
          detergent:             meta.detergent ?? "standard",
          fabricSoftener:        meta.fabricSoftener === "true",
          oxiClean:              meta.oxiClean === "true",
          colorSafeBleach:       meta.colorSafeBleach === "true",
          stripePaymentIntentId: paymentIntent,
          firstPickupDateStr:    meta.pickupDate,
          firstDeliveryDateStr:  meta.deliveryDate,
          stripeAccountId:       acct,
          locationId:            meta.locationId || undefined,
        }).catch(err => console.error("[stripe] createSubscription failed:", err))
      }

      // ── Customer ticked "make this recurring?" at checkout. The first order is a
      // normal one-time booking; this just starts a subscription that repeats the
      // same pickup/delivery weekdays + windows at the order's own $/lb (the regular
      // rate — no subscription discount). Cancel anytime. ──
      let recurringCancelToken: string | undefined
      if (frequency === "one_time" && (meta.recurOptIn === "weekly" || meta.recurOptIn === "biweekly") && booking?.id && meta.pickupDate && meta.deliveryDate) {
        // Dates are stamped as ISO at local midnight; +12h keeps the UTC weekday == the local weekday.
        const dayName = (iso: string) =>
          new Date(new Date(iso).getTime() + 12 * 3600 * 1000)
            .toLocaleDateString("en-US", { weekday: "long", timeZone: "UTC" }).toLowerCase()
        const optInSub = await createSubscription({
          bookingId:             booking.id,
          customerName:          meta.customerName,
          customerEmail:         meta.customerEmail,
          customerPhone:         meta.customerPhone,
          customerAddress:       meta.address,
          frequency:             meta.recurOptIn,
          pickupDayOfWeek:       dayName(meta.pickupDate),
          pickupTimeWindow:      meta.pickupTimeWindow,
          deliveryDayOfWeek:     dayName(meta.deliveryDate),
          deliveryTimeWindow:    meta.deliveryTimeWindow,
          pricePerLbCents:       meta.pricePerLbCents ? parseInt(meta.pricePerLbCents) : 279,
          detergent:             meta.detergent ?? "standard",
          fabricSoftener:        meta.fabricSoftener === "true",
          oxiClean:              meta.oxiClean === "true",
          colorSafeBleach:       meta.colorSafeBleach === "true",
          stripePaymentIntentId: paymentIntent,
          firstPickupDateStr:    meta.pickupDate,
          firstDeliveryDateStr:  meta.deliveryDate,
          stripeAccountId:       acct,
          locationId:            meta.locationId || undefined,
        }).catch(err => { console.error("[stripe] opt-in createSubscription failed:", err); return null })
        if (optInSub?.ok && optInSub.id) recurringCancelToken = signRecurringCancelToken(optInSub.id)
      }

      // ── Send confirmation emails (fire-and-forget, don't block payment) ──
      if (meta.customerEmail) {
        const estimatedTotal = `$${(preAuthCents / 100).toFixed(2)}`
        const emailData = {
          customerName:    meta.customerName ?? "Customer",
          customerEmail:   meta.customerEmail,
          serviceType:     meta.serviceType ?? "comforter_wash",
          pickupDate:      meta.pickupDate ?? "",
          pickupTimeWindow: meta.pickupTimeWindow ?? "",
          deliveryDate:    meta.deliveryDate ?? "",
          deliveryTimeWindow: meta.deliveryTimeWindow ?? "",
          pickupAddress:   meta.address ?? "",
          numComforters:   meta.numComforters ? parseInt(meta.numComforters) : meta.quantity ? parseInt(meta.quantity) : 1,
          comforterSizes:  meta.comforterSizes ?? undefined,
          pounds:          meta.pounds ? parseFloat(meta.pounds) : undefined,
          estimatedTotal,
          bookingId:       booking?.id ?? "",
          shortCode:       booking?.short_code ?? undefined,
          recurringCancelToken,
        }

        // Customer confirmation (don't await — keeps payment flow fast)
        sendBookingConfirmationEmail(emailData).catch(err =>
          console.error("[stripe] Customer confirmation email failed:", err)
        )

        // Admin new-order alert
        sendAdminNewOrderEmail({
          ...emailData,
          customerPhone:      meta.customerPhone ?? "",
          preAuthTotal:       estimatedTotal,
          subscriptionFrequency: frequency,
        }).catch(err =>
          console.error("[stripe] Admin alert email failed:", err)
        )

        // Auto-create account for new recurring subscribers
        const isRecurring = frequency === "weekly" || frequency === "biweekly"
        if (isRecurring && meta.customerEmail && meta.customerName) {
          import("@/app/actions/customer-auth").then(({ createAccountForSubscriber }) =>
            createAccountForSubscriber(
              meta.customerEmail!,
              meta.customerName!,
              meta.customerPhone ?? "",
            ).catch(err => console.error("[stripe] createAccountForSubscriber failed:", err))
          )
        }
      }

      return { success: true }
    }

    // Payment genuinely hasn't gone through yet (e.g. this fired before
    // Stripe finished confirming) — previously this fell through to an
    // unconditional `return { success: true }` below, which told the
    // customer "Payment authorized!" while silently never creating the
    // booking. Surface it as a failure instead so Checkout shows an error
    // and nothing is falsely confirmed.
    return { success: false, error: "Payment not yet confirmed — please try again in a moment." }
  } catch (error) {
    console.error("[stripe] handleSuccessfulPayment error:", error)
    return { success: false, error: "Failed to save booking" }
  }
}
