"use client"

import { useEffect, useRef, useState } from "react"
import { getAccountCreditCents } from "@/app/actions/referrals"

// Auto-applies a customer's account credit (referral_credits) in the cart.
// It rides in the forms' existing gift-card slot under the sentinel code
// ACCOUNT-CREDIT, so totals, the pre-auth ceiling and the Stripe metadata all
// work unchanged; the server recognises the sentinel (startCheckoutSession
// re-validates it, handleSuccessfulPayment consumes it after payment).
const CODE = "ACCOUNT-CREDIT"

interface Props {
  email: string
  subtotalCents: number
  currentCode: string | null
  onApply: (code: string, discountCents: number) => void
  onRemove: () => void
}

export function AccountCreditAutoApply({ email, subtotalCents, currentCode, onApply, onRemove }: Props) {
  const [creditCents, setCreditCents] = useState(0)
  const [dismissed, setDismissed] = useState(false)
  const applied = useRef<number | null>(null)

  useEffect(() => {
    let cancelled = false
    const e = (email || "").trim()
    if (!e.includes("@")) { setCreditCents(0); return }
    getAccountCreditCents(e)
      .then(c => { if (!cancelled) setCreditCents(c) })
      .catch(() => { if (!cancelled) setCreditCents(0) })
    return () => { cancelled = true }
  }, [email])

  // Never fight a real gift card the customer typed in themselves.
  const otherCardActive = !!currentCode && currentCode !== CODE
  const cents = dismissed || otherCardActive ? 0 : Math.min(creditCents, Math.max(0, subtotalCents))

  useEffect(() => {
    if (cents > 0) {
      if (applied.current !== cents) { applied.current = cents; onApply(CODE, cents) }
    } else if (applied.current !== null) {
      applied.current = null
      if (!otherCardActive) onRemove()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cents, otherCardActive])

  if (cents <= 0) return null

  return (
    <div className="flex items-center justify-between bg-green-50 border border-green-200 rounded-xl px-4 py-3">
      <div>
        <div className="flex items-center gap-2">
          <span className="text-green-700 font-bold text-sm">Account credit</span>
          <span className="text-green-700 text-xs font-semibold">-${(cents / 100).toFixed(2)}</span>
        </div>
        <p className="text-xs text-green-700/70 mt-0.5">Applied automatically to this order</p>
      </div>
      <button type="button" onClick={() => setDismissed(true)}
        className="text-xs text-green-700 hover:text-red-500 font-bold uppercase tracking-wide transition-colors">
        Remove
      </button>
    </div>
  )
}
