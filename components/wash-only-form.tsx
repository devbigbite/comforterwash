"use client"

import { useState, useEffect, type ReactNode } from "react"
import { createClient } from "@/lib/supabase/client"
import { getAuthenticatedProfile, createOptionalAccount } from "@/app/actions/customer-auth"
import { CheckCircle2 } from "lucide-react"
import { Card, CardContent } from "@/components/ui/card"
import { Label } from "@/components/ui/label"
import { Input } from "@/components/ui/input"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import { dayAbbr, monthAbbr, formatShortDate } from "@/lib/i18n-date"
import type { Locale } from "@/lib/i18n"
import Checkout from "./checkout"
import { Checkbox } from "@/components/ui/checkbox"
import { PromoCodeField } from "@/components/promo-code-field"
import { GiftCardField } from "@/components/gift-card-field"
import { AccountCreditAutoApply } from "@/components/account-credit-auto-apply"
import { getExcludedDates } from "@/app/actions/holidays"
import { getPricingConfig, type PricingConfig, getWashOnlyBagConfig, type WashOnlyBagConfig } from "@/app/actions/pricing"
import { getServiceOptions, type ServiceOption } from "@/app/actions/service-options"
import { effectivePriceForOrder, unitSuffix } from "@/lib/service-option-utils"
import { getCustomerPreferences, saveCustomerPreferences } from "@/app/actions/customer-preferences"
import { getTipsEnabled, getDeliveryFeeSettings, getComforterPromo } from "@/app/actions/settings"
import { calcDeliveryFee, calcTip, TIP_PRESETS, type TipOption, type DeliveryFeeConfig } from "@/lib/checkout-fees"
import { isOnOrAfterMinPickup, isBeforeSameDayCutoff } from "@/lib/pickup-cutoff"
import { isPickupDay, isDeliveryDay, getEarliestRouteDelivery, getTimeWindowsForDate, isSameDayEligible, type Route, type TimeWindow } from "@/lib/route-availability"
import { getActiveRoutes } from "@/app/actions/routes"
import { getSameDayConfig, type SameDayConfig } from "@/app/actions/same-day"
import { getTimezoneLabel } from "@/lib/timezone-label"
import { useLang } from "@/components/lang-provider"
import { AddressAutocomplete } from "@/components/address-autocomplete"
import { BagSizeIcon } from "@/components/bag-size-icon"

let PRICE_PER_LB = 219  // $2.19 in cents — overwritten on mount
let MIN_POUNDS = 18
const LBS_PER_BAG = 18
// ── Comforter add-on ─────────────────────────────────────────────────────────
type CSize = "twin" | "full" | "queen" | "king"
let COMFORTER_CENTS: Record<CSize, number> = { twin: 2900, full: 3300, queen: 3800, king: 4300 }
let COMFORTER_PROMO_CENTS = 3300
const COMFORTER_SIZE_DEFS: { id: CSize; label: string; note: string }[] = [
  { id: "twin",  label: "Twin",  note: 'Up to 50″×70″' },
  { id: "full",  label: "Full",  note: 'Up to 54″×75″' },
  { id: "queen", label: "Queen", note: 'Up to 60″×80″' },
  { id: "king",  label: "King",  note: 'Up to 108″×90″' },
]
function buildComforterSizes() {
  return COMFORTER_SIZE_DEFS.map(s => ({ ...s, cents: COMFORTER_CENTS[s.id] }))
}


function bagsToEstLbs(bags: number) {
  return Math.max(bags * LBS_PER_BAG, MIN_POUNDS)
}

function DateStrip({ selected, onSelect, isAvailable, tomorrow, locale }: {
  selected: Date | undefined
  onSelect: (d: Date) => void
  isAvailable: (d: Date) => boolean
  tomorrow: string
  locale: Locale
}) {
  const today = new Date(); today.setHours(0, 0, 0, 0)
  const dates = Array.from({ length: 28 }, (_, i) => {
    const d = new Date(today); d.setDate(today.getDate() + i + 1); return d
  })
  const isSameDay = (a: Date, b: Date) =>
    a.getDate() === b.getDate() && a.getMonth() === b.getMonth() && a.getFullYear() === b.getFullYear()
  const dayHint = (d: Date) => {
    const diff = Math.round((d.getTime() - today.getTime()) / 86400000)
    return diff === 1 ? tomorrow : ""
  }

  return (
    <div className="overflow-x-auto pb-1 -mx-1">
      <div className="flex gap-2 px-1 w-max">
        {dates.map((d, i) => {
          const avail = isAvailable(d)
          const sel = !!selected && isSameDay(d, selected)
          const hint = dayHint(d)
          return (
            <button key={i} type="button" disabled={!avail} onClick={() => onSelect(d)}
              className={cn(
                "flex flex-col items-center justify-center w-[62px] rounded-2xl border-2 py-2.5 transition-all shrink-0",
                sel ? "bg-[var(--brand-accent)] border-[var(--brand-accent)] text-white shadow-md"
                  : avail ? "bg-white border-gray-200 text-[var(--brand-primary)] hover:border-[var(--brand-accent)] hover:shadow-sm cursor-pointer"
                  : "bg-gray-50 border-gray-100 text-gray-300 cursor-not-allowed"
              )}>
              <span className={cn("text-[10px] font-bold uppercase tracking-wider", sel ? "text-white/80" : avail ? "text-gray-400" : "text-gray-300")}>{dayAbbr(locale, d.getDay())}</span>
              <span className={cn("text-xl font-extrabold leading-tight my-0.5", sel ? "text-white" : avail ? "text-[var(--brand-primary)]" : "text-gray-300")}>{d.getDate()}</span>
              <span className={cn("text-[10px] font-bold uppercase", sel ? "text-white/70" : avail ? "text-gray-400" : "text-gray-300")}>{monthAbbr(locale, d.getMonth())}</span>
              {hint && <span className={cn("text-[9px] mt-0.5 font-medium", sel ? "text-white/60" : "text-[var(--brand-accent)]")}>{hint}</span>}
            </button>
          )
        })}
      </div>
    </div>
  )
}

function TimeSlotPicker({ value, onChange, label, windows }: { value: string; onChange: (v: string) => void; label: string; windows: TimeWindow[] }) {
  // Only one time slot on this day -> preselect it so the customer doesn't have to tap it.
  useEffect(() => {
    if (windows.length === 1 && value !== windows[0].label && value !== "ASAP" && value !== "Same day") {
      onChange(windows[0].label)
    }
  }, [windows, value, onChange])
  return (
    <div>
      <p className="text-xs text-center text-gray-400 mb-3 mt-4">{label}</p>
      <div className="flex gap-2 justify-center flex-wrap">
        {windows.map((w) => (
          <button key={w.id} type="button" onClick={() => onChange(w.label)}
            className={cn("px-6 py-2.5 rounded-xl font-bold text-sm transition-all",
              value === w.label ? "bg-[var(--brand-accent)] text-white shadow-sm" : "bg-gray-100 text-gray-600 hover:bg-gray-200")}>
            {w.label}
          </button>
        ))}
      </div>
    </div>
  )
}

export function WashOnlyForm({ initialPricing, topSlot, timezone }: { initialPricing?: PricingConfig; topSlot?: ReactNode; timezone?: string }) {
  const { translations: tr, locale } = useLang()
  const tf = tr.form
  const tw = tr.washFoldForm
  const tb = tr.bookingForm
  const two = tr.washOnlyForm

  // Detergent/extra names & descriptions are admin-entered per option (service_options
  // table) with optional name_es/description_es columns — fall back to the English
  // value when no Spanish translation was entered for that option.
  function optName(opt: ServiceOption) { return (locale === "es" && opt.name_es) ? opt.name_es : opt.name }
  function optDesc(opt: ServiceOption) { return (locale === "es" && opt.description_es) ? opt.description_es : opt.description }

  const STEPS = [
    { id: 1, label: tf.stepService },
    { id: 2, label: tf.stepDetergent },
    { id: 3, label: tf.stepYourInfo },
    { id: 4, label: tf.stepConfirm },
  ]

  const [step, setStep] = useState<1 | 2 | 3 | 4 | "payment">(1)
  const [formData, setFormData] = useState({
    name: "", email: "", phone: "",
    pickupStreet: "", pickupUnit: "", pickupCity: "", pickupState: "FL", pickupZip: "",
    sameAddress: true,
    deliveryStreet: "", deliveryUnit: "", deliveryCity: "", deliveryState: "FL", deliveryZip: "",
    pickupDate: undefined as Date | undefined,
    deliveryDate: undefined as Date | undefined,
    pickupTimeWindow: "",
    deliveryTimeWindow: "",
    numBags: 1,
    pounds: bagsToEstLbs(1),
    detergentId: "" as string,
    selectedExtras: {} as Record<string, boolean>,
    specialInstructions: "",
    signature: "",
    agreedToTerms: false,
    smsConsent: false,
  })
  const [excludedDates, setExcludedDates] = useState<Set<string>>(new Set())
  const [activeRoutes, setActiveRoutes] = useState<Route[]>([])
  const [sameDayConfig, setSameDayConfig] = useState<SameDayConfig>({ enabled: false, feeCents: 0, cutoffHour: 12 })
  const [sameDay, setSameDay] = useState(false)
  const [promo, setPromo] = useState<{ code: string; discountCents: number } | null>(null)
  const [giftCard, setGiftCard] = useState<{ code: string; discountCents: number } | null>(null)
  const [tipOption, setTipOption] = useState<TipOption>("none")
  const [tipsEnabled, setTipsEnabled] = useState(true)
  const [customTipCents, setCustomTipCents] = useState(0)
  const [feeConfig, setFeeConfig] = useState<DeliveryFeeConfig>({ comforterCents: 0, washFoldCents: 0, washOnlyCents: 0 })
  // Seed from server-side prop to avoid flash of wrong prices
  if (initialPricing) {
    PRICE_PER_LB = initialPricing.washOnlyCents
    MIN_POUNDS = initialPricing.washOnlyMinLbs
  }
  const [priceCents, setPriceCents] = useState(PRICE_PER_LB)
  const [minLbs, setMinLbs] = useState(MIN_POUNDS)

  // ── Wash Only "per_bag"/"both" pricing (mirrors wash-fold-form.tsx) ──
  const [bagConfig, setBagConfig] = useState<WashOnlyBagConfig>({ mode: "per_lb", bagSizes: [] })
  const [bagQtys, setBagQtys] = useState<Record<string, number>>({})
  const [bothModeChoice, setBothModeChoice] = useState<"per_lb" | "per_bag">("per_lb")
  const isBagMode = bagConfig.bagSizes.length > 0 && (
    bagConfig.mode === "per_bag" || (bagConfig.mode === "both" && bothModeChoice === "per_bag")
  )
  const totalBagQty = Object.values(bagQtys).reduce((a, b) => a + b, 0)
  const bagSubtotalCents = bagConfig.bagSizes.reduce((sum, b) => sum + (bagQtys[b.id] ?? 0) * b.priceCents, 0)
  const [detergentOptions, setDetergentOptions] = useState<ServiceOption[]>([])
  const [extraOptions, setExtraOptions] = useState<ServiceOption[]>([])
  const [comforterAddon, setComforterAddon] = useState(false)
  const [comforterQtys, setComforterQtys] = useState<Record<CSize, number>>({ twin: 0, full: 0, queen: 0, king: 0 })
  const [comforterSizesList, setComforterSizesList] = useState(buildComforterSizes())
  const [comforterPromo, setComforterPromo] = useState(false)
  const [comforterPromoCents, setComforterPromoCents] = useState(COMFORTER_PROMO_CENTS)

  // ── Auth gate state ───────────────────────────────────────────────────────
  const [emailCheckState, setEmailCheckState] = useState<"idle" | "otp_sent" | "verified">("idle")
  const [otpCode, setOtpCode] = useState("")
  const [otpLoading, setOtpLoading] = useState(false)
  const [otpError, setOtpError] = useState("")
  const [showAccountPrompt, setShowAccountPrompt] = useState(false)
  const [accountCreating, setAccountCreating] = useState(false)
  const [accountCreated, setAccountCreated] = useState(false)

  async function handleEmailBlur() {
    const email = formData.email.trim()
    if (!email || emailCheckState !== "idle") return
    const supabase = createClient()
    const { error } = await supabase.auth.signInWithOtp({
      email,
      options: { shouldCreateUser: false },
    })
    if (!error) setEmailCheckState("otp_sent")
  }

  const [prefsApplied, setPrefsApplied] = useState(false)
  async function handlePhoneBlur() {
    const digits = formData.phone.replace(/\D/g, "")
    if (digits.length < 10 || prefsApplied) return
    const prefs = await getCustomerPreferences(formData.phone)
    if (prefs) {
      setFormData(p => ({
        ...p,
        detergentId: prefs.detergentId ?? p.detergentId,
        selectedExtras: { ...p.selectedExtras, ...Object.fromEntries(prefs.extraIds.map(id => [id, true])) },
      }))
      setPrefsApplied(true)
    }
  }

  async function verifyOtp() {
    setOtpLoading(true)
    setOtpError("")
    const supabase = createClient()
    const { error } = await supabase.auth.verifyOtp({
      email: formData.email.trim(),
      token: otpCode,
      type: "email",
    })
    if (error) {
      setOtpError("Invalid or expired code. Try again.")
      setOtpLoading(false)
      return
    }
    const profile = await getAuthenticatedProfile()
    if (profile) {
      setFormData(p => ({
        ...p,
        name:  profile.fullName  || p.name,
        phone: profile.phone     || p.phone,
        pickupStreet: profile.savedStreet || p.pickupStreet,
        pickupUnit:   profile.savedUnit   || p.pickupUnit,
        pickupCity:   profile.savedCity   || p.pickupCity,
        pickupState:  profile.savedState  || p.pickupState,
        pickupZip:    profile.savedZip    || p.pickupZip,
      }))
    }
    setEmailCheckState("verified")
    setOtpCode("")
    setOtpLoading(false)
  }

  async function handleCreateAccount() {
    setAccountCreating(true)
    await createOptionalAccount(formData.email, formData.name, formData.phone)
    setAccountCreating(false)
    setAccountCreated(true)
  }

  useEffect(() => {
    getExcludedDates().then(dates => setExcludedDates(new Set(dates)))
    getActiveRoutes().then(setActiveRoutes)
    getSameDayConfig().then(setSameDayConfig)
    getComforterPromo().then(setComforterPromo)
    getDeliveryFeeSettings().then(s => setFeeConfig(s))
    getTipsEnabled().then(setTipsEnabled)
    getPricingConfig().then(cfg => {
      PRICE_PER_LB = cfg.washOnlyCents
      MIN_POUNDS = cfg.washOnlyMinLbs
      setPriceCents(cfg.washOnlyCents)
      setMinLbs(cfg.washOnlyMinLbs)
      if (cfg.comforterTwinCents) { COMFORTER_CENTS = { twin: cfg.comforterTwinCents, full: cfg.comforterFullCents ?? 3300, queen: cfg.comforterQueenCents ?? 3800, king: cfg.comforterKingCents ?? 4300 }; setComforterSizesList(buildComforterSizes()) }
      if (cfg.comforterPromoCents) { COMFORTER_PROMO_CENTS = cfg.comforterPromoCents; setComforterPromoCents(cfg.comforterPromoCents) }
    })
    getWashOnlyBagConfig().then(cfg => {
      // Only ever show sizes the tenant currently has enabled -- a size they
      // configured but unchecked in admin should not appear here even though
      // it's still stored (so they can re-enable it later without re-entering
      // its price).
      const activeCfg = { ...cfg, bagSizes: cfg.bagSizes.filter(b => b.enabled) }
      setBagConfig(activeCfg)
      if ((activeCfg.mode === "per_bag" || activeCfg.mode === "both") && activeCfg.bagSizes.length > 0) {
        setBagQtys({ [activeCfg.bagSizes[0].id]: 1 })
      }
    })
    Promise.all([getServiceOptions("detergent"), getServiceOptions("extra")]).then(([dets, exts]) => {
      setDetergentOptions(dets)
      setExtraOptions(exts)
      if (dets.length > 0) setFormData(f => ({ ...f, detergentId: dets[0].id }))
      if (exts.length > 0) {
        const init: Record<string, boolean> = {}
        exts.forEach(e => { init[e.id] = false })
        setFormData(f => ({ ...f, selectedExtras: init }))
      }
    })
  }, [])

  const isExcluded = (d: Date) => excludedDates.has(d.toISOString().split("T")[0])

  const isPickupAvailable = (d: Date) => {
    if (isExcluded(d) || !isOnOrAfterMinPickup(d, timezone)) return false
    if (activeRoutes.length === 0) {
      const day = d.getDay(); return day === 1 || day === 2 || day === 3
    }
    return isPickupDay(d, activeRoutes)
  }

  // Never auto-suggest a closed holiday: roll forward to the next open delivery day.
  const suggestDelivery = (pickup: Date): Date => {
    const nx = new Date(getEarliestRouteDelivery(pickup, activeRoutes))
    for (let i = 0; i < 30 && (isExcluded(nx) || nx.getDay() === 0 || (activeRoutes.length > 0 && !isDeliveryDay(nx, activeRoutes))); i++) nx.setDate(nx.getDate() + 1)
    return nx
  }

  const isDeliveryAvailable = (d: Date) => {
    if (isExcluded(d)) return false
    const available = activeRoutes.length > 0
      ? isDeliveryDay(d, activeRoutes)
      : [1, 2, 3].includes(d.getDay())
    if (!available) return false
    if (formData.pickupDate) {
      const min = new Date(formData.pickupDate); min.setDate(min.getDate() + 2); min.setHours(0, 0, 0, 0)
      return d >= min
    }
    return true
  }

  const selectedDetergent = detergentOptions.find(d => d.id === formData.detergentId)
  const selectedExtrasList = extraOptions.filter(e => formData.selectedExtras[e.id])
  const qty = { pounds: formData.pounds, items: formData.numBags, loads: formData.numBags }
  const extrasCents = (selectedDetergent ? effectivePriceForOrder(selectedDetergent, qty) : 0) + selectedExtrasList.reduce((s, e) => s + effectivePriceForOrder(e, qty), 0)
  const baseCents = isBagMode ? bagSubtotalCents : Math.max(formData.pounds * priceCents, minLbs * priceCents)
  const comforterTotalCount = comforterAddon ? Object.values(comforterQtys).reduce((a, b) => a + b, 0) : 0
  const comforterSubtotalCents = comforterAddon
    ? comforterPromo
      ? comforterTotalCount * comforterPromoCents
      : comforterSizesList.reduce((acc, s) => acc + comforterQtys[s.id as CSize] * s.cents, 0)
    : 0
  const laundrySubtotalCents = baseCents + extrasCents
  const subtotalCents      = laundrySubtotalCents + comforterSubtotalCents
  const discountCents      = promo ? Math.min(promo.discountCents, subtotalCents) : 0
  const afterDiscountCents = subtotalCents - discountCents
  const deliveryFeeCents   = calcDeliveryFee(feeConfig, "wash_only")
  const sameDayFeeCents    = sameDay ? sameDayConfig.feeCents : 0
  const tipCents           = calcTip(tipOption, customTipCents, afterDiscountCents)
  const totalBeforeGiftCardCents = afterDiscountCents + deliveryFeeCents + sameDayFeeCents + tipCents
  const giftCardDiscountCents = giftCard ? Math.min(giftCard.discountCents, Math.max(0, totalBeforeGiftCardCents - 50)) : 0
  const totalCents         = totalBeforeGiftCardCents - giftCardDiscountCents
  // Bag pricing is a flat, already-locked-in price -- no weight-uncertainty
  // cushion needed (mirrors wash-fold-form.tsx's isBagMode handling).
  const preAuthCentsRaw    = isBagMode
    ? Math.ceil((laundrySubtotalCents - discountCents + deliveryFeeCents)) + comforterSubtotalCents + tipCents + sameDayFeeCents
    : Math.ceil(((laundrySubtotalCents - discountCents + deliveryFeeCents) * 1.10)) + comforterSubtotalCents + tipCents + sameDayFeeCents
  const preAuthCents       = Math.max(50, preAuthCentsRaw - giftCardDiscountCents)
  const totalDisplay       = (totalCents / 100).toFixed(2)

  const priceLabel = `$${(priceCents / 100).toFixed(2)}/lb`

  // isPickupAvailable and isDeliveryAvailable defined above near isExcluded

  const canStep1 = !!formData.pickupDate && !!formData.deliveryDate && !!formData.pickupTimeWindow && !!formData.deliveryTimeWindow
  function buildAddr(street: string, unit: string, city: string, state: string, zip: string) {
    // Apt/unit gets its own comma-delimited segment right after the street —
    // what USPS, Google Maps and Shipday all expect. Dropped entirely when
    // blank so single-family addresses don't grow an empty ", ,".
    return [street, unit.trim(), `${city}, ${state} ${zip}`].filter(Boolean).join(", ").trim()
  }
  const pickupAddrFull = !!formData.pickupStreet && !!formData.pickupCity && !!formData.pickupState && !!formData.pickupZip
  const deliveryAddrFull = formData.sameAddress || (!!formData.deliveryStreet && !!formData.deliveryCity && !!formData.deliveryState && !!formData.deliveryZip)
  const canStep3 = !!formData.name && !!formData.email && !!formData.phone && pickupAddrFull && deliveryAddrFull
  const canStep4 = formData.agreedToTerms && formData.smsConsent && formData.signature.trim().length > 0

  if (step === "payment") {
    return (
      <Card className="shadow-lg border-0 ring-1 ring-gray-100 overflow-hidden">
        <CardContent className="pt-6 space-y-5">
          <div className="rounded-2xl bg-[#fdf6f5] p-5 space-y-2.5">
            <h3 className="font-bold text-[var(--brand-primary)] text-sm uppercase tracking-wide mb-3">{tw.orderSummary}</h3>
            {[
              { label: tf.labelService, value: "Wash Only (no folding)" },
              { label: tf.labelRate, value: priceLabel },
              { label: tf.labelBags, value: `${formData.numBags} ${formData.numBags > 1 ? tf.bags : tf.bag}` },
              { label: tf.labelEstWeight, value: `~${formData.pounds} lbs` },
              { label: tw.detergentLabel, value: selectedDetergent?.name ?? "" },
              ...(selectedExtrasList.length > 0 ? [{ label: tf.labelExtras ?? "Extras", value: selectedExtrasList.map(e => e.name).join(", ") }] : []),
              ...(comforterTotalCount > 0 ? [{
                label: "🛏️ Comforters",
                value: comforterSizesList.filter(s => comforterQtys[s.id as CSize] > 0)
                  .map(s => `${s.label} ×${comforterQtys[s.id as CSize]}`).join(", ")
                  + ` · +$${(comforterSubtotalCents/100).toFixed(2)}`
              }] : []),
              { label: tf.labelPickup,   value: formData.pickupDate ? `${formatShortDate(formData.pickupDate, locale)} · ${formData.pickupTimeWindow}` : "" },
              { label: tf.labelDelivery, value: formData.deliveryDate ? `${formatShortDate(formData.deliveryDate, locale)} · ${formData.deliveryTimeWindow}` : "" },
              { label: "Pickup Address", value: buildAddr(formData.pickupStreet, formData.pickupUnit, formData.pickupCity, formData.pickupState, formData.pickupZip) },
              ...(!formData.sameAddress ? [{ label: "Delivery Address", value: buildAddr(formData.deliveryStreet, formData.deliveryUnit, formData.deliveryCity, formData.deliveryState, formData.deliveryZip) }] : []),
            ].map((row) => (
              <div key={row.label} className="flex justify-between gap-4 text-sm">
                <span className="text-gray-400 shrink-0">{row.label}</span>
                <span className="font-medium text-[var(--brand-primary)] text-right">{row.value}</span>
              </div>
            ))}
            {deliveryFeeCents > 0 && (
              <div className="flex justify-between gap-4 text-gray-600">
                <span className="shrink-0">{feeConfig.label || "Delivery fee"}</span>
                <span className="font-semibold">${(deliveryFeeCents / 100).toFixed(2)}</span>
              </div>
            )}
            {sameDayFeeCents > 0 && (
              <div className="flex justify-between gap-4 text-gray-600">
                <span className="shrink-0">Same-day delivery fee</span>
                <span className="font-semibold">${(sameDayFeeCents / 100).toFixed(2)}</span>
              </div>
            )}
            {tipCents > 0 && (
              <div className="flex justify-between gap-4 text-gray-600">
                <span className="shrink-0">Tip</span>
                <span className="font-semibold">${(tipCents / 100).toFixed(2)}</span>
              </div>
            )}
            <div className="border-t border-[var(--brand-primary)]/10 pt-2.5 flex justify-between font-extrabold text-base">
              <span className="text-[var(--brand-primary)]">{tf.preAuthEst}</span>
              <span className="text-[var(--brand-accent)]">${totalDisplay}</span>
            </div>
            <p className="text-[10px] text-gray-400">{tw.chargedAtSummary.replace("{priceLabel}", priceLabel).replace("18 lb", `${minLbs} lb`)}</p>
          </div>
          <Checkout
            amountCents={preAuthCents}
            label={isBagMode ? `Wash Only — ${totalBagQty} bag(s)` : `Wash Only — ~${formData.pounds} lbs`}
            manualCapture={true}
            onSuccess={() => {
              if (emailCheckState !== "verified") setShowAccountPrompt(true)
              saveCustomerPreferences(formData.phone, formData.detergentId || null, selectedExtrasList.map(e => e.id))
            }}
            metadata={{
              customerName: formData.name,
              customerEmail: formData.email,
              customerPhone: formData.phone,
              address: buildAddr(formData.pickupStreet, formData.pickupUnit, formData.pickupCity, formData.pickupState, formData.pickupZip),
              deliveryAddress: formData.sameAddress
                ? buildAddr(formData.pickupStreet, formData.pickupUnit, formData.pickupCity, formData.pickupState, formData.pickupZip)
                : buildAddr(formData.deliveryStreet, formData.deliveryUnit, formData.deliveryCity, formData.deliveryState, formData.deliveryZip),
              pickupDate: formData.pickupDate?.toISOString() || "",
              deliveryDate: formData.deliveryDate?.toISOString() || "",
              pickupTimeWindow: formData.pickupTimeWindow,
              deliveryTimeWindow: formData.deliveryTimeWindow,
              signature: formData.signature,
              agreedToTerms: formData.agreedToTerms.toString(),
              smsConsent: formData.smsConsent.toString(),
              serviceType: "wash_only",
              subscriptionFrequency: "one_time",
              pricePerLbCents: String(priceCents),
              pounds: String(isBagMode ? totalBagQty * LBS_PER_BAG : formData.pounds),
              numBags: String(isBagMode ? Math.max(1, totalBagQty) : formData.numBags),
              washOnlyBagSelection: isBagMode
                ? JSON.stringify(bagConfig.bagSizes.filter(b => (bagQtys[b.id] ?? 0) > 0).map(b => ({ id: b.id, qty: bagQtys[b.id] })))
                : "",
              numComforters: String(comforterTotalCount),
              comforterSizes: comforterAddon && comforterTotalCount > 0
                ? comforterSizesList.filter(s => comforterQtys[s.id as CSize] > 0)
                    .map(s => `${s.label}:${comforterQtys[s.id as CSize]}`).join(",")
                : "",
              flatRatePromo: comforterPromo.toString(),
              detergent: selectedDetergent?.name ?? "",
              extras: selectedExtrasList.map(e => e.name).join(", "),
              extrasCents: String(extrasCents),
              promoCode: promo?.code ?? "",
              promoDiscountCents: String(discountCents),
              giftCardCode: giftCard?.code ?? "",
              giftCardDiscountCents: String(giftCardDiscountCents),
              deliveryFeeCents: String(deliveryFeeCents),
              sameDay: sameDay.toString(),
              sameDayFeeCents: String(sameDayFeeCents),
              tipCents: String(tipCents),
              specialInstructions: formData.specialInstructions,
            }}
          />

          {/* Post-payment: invite new customer to create an account */}
          {showAccountPrompt && !accountCreated && (
            <div className="rounded-2xl border-2 border-[var(--brand-primary)]/15 bg-[#fdf6f5] p-5 space-y-3">
              <div>
                <p className="font-bold text-[var(--brand-primary)] text-sm">Save your info for next time?</p>
                <p className="text-xs text-gray-500 mt-1">We&apos;ll create a free account so you can re-order without re-entering everything.</p>
              </div>
              <div className="flex gap-2">
                <Button
                  className="flex-1 h-10 text-sm font-bold bg-[var(--brand-primary)] hover:bg-[#1a3a5c]"
                  disabled={accountCreating}
                  onClick={handleCreateAccount}
                >
                  {accountCreating ? "Creating…" : "Yes, create my account"}
                </Button>
                <Button variant="outline" className="h-10 text-sm text-gray-400" onClick={() => setShowAccountPrompt(false)}>
                  No thanks
                </Button>
              </div>
            </div>
          )}
          {accountCreated && (
            <div className="flex items-center gap-2 rounded-xl bg-green-50 border border-green-100 px-3 py-3">
              <CheckCircle2 className="h-4 w-4 text-green-600 shrink-0" />
              <p className="text-sm text-green-700 font-semibold">Account created! Check your email for a sign-in link.</p>
            </div>
          )}

          <button className="w-full text-gray-400 hover:text-gray-600 text-sm py-2 transition-colors" onClick={() => setStep(4)}>
            {tf.backToReview}
          </button>
        </CardContent>
      </Card>
    )
  }

  return (
    <Card className="shadow-lg border-0 ring-1 ring-gray-100 overflow-hidden">
      <CardContent className="pt-6">
        {/* Progress */}
        <div className="flex items-center mb-8">
          {STEPS.map((s, i) => (
            <div key={s.id} className="flex items-center flex-1 last:flex-none">
              <div className="flex flex-col items-center gap-1">
                <div className={cn("w-8 h-8 rounded-full flex items-center justify-center text-xs font-bold transition-all",
                  step === s.id ? "bg-[var(--brand-primary)] text-white ring-4 ring-[var(--brand-primary)]/15"
                    : (step as number) > s.id ? "bg-[var(--brand-accent)] text-white" : "bg-gray-100 text-gray-400")}>
                  {(step as number) > s.id ? "✓" : s.id}
                </div>
                <span className={cn("text-[10px] font-semibold uppercase tracking-wide hidden sm:block",
                  step === s.id ? "text-[var(--brand-primary)]" : "text-gray-300")}>{s.label}</span>
              </div>
              {i < STEPS.length - 1 && (
                <div className={cn("flex-1 h-0.5 mx-2 mb-4 transition-colors", (step as number) > s.id ? "bg-[var(--brand-accent)]" : "bg-gray-100")} />
              )}
            </div>
          ))}
        </div>

        {/* ── STEP 1: Bags + Dates ── */}
        {step === 1 && (
          <div className="space-y-7">
            <div>
              <h3 className="text-xl font-extrabold text-[var(--brand-primary)] mb-1">{tw.howManyBags}</h3>
            </div>
            {topSlot}

            {/* When the tenant offers both pricing modes, let the customer choose up front */}
            {bagConfig.mode === "both" && bagConfig.bagSizes.length > 0 && (
              <div className="space-y-2.5">
                <h4 className="text-base font-extrabold text-[var(--brand-primary)] mb-1">How would you like to pay?</h4>
                <div className="grid grid-cols-2 gap-3">
                  <button type="button"
                    onClick={() => setBothModeChoice("per_lb")}
                    className={cn("text-left p-4 rounded-2xl border-2 transition-colors",
                      bothModeChoice === "per_lb" ? "border-[var(--brand-accent)] bg-[#fdf6f3]" : "border-gray-200 bg-white hover:border-gray-300")}>
                    <p className="font-extrabold text-sm text-[var(--brand-primary)]">Pay by the pound</p>
                    <p className="text-xs text-gray-400 mt-0.5">{priceLabel}</p>
                  </button>
                  <button type="button"
                    onClick={() => setBothModeChoice("per_bag")}
                    className={cn("text-left p-4 rounded-2xl border-2 transition-colors",
                      bothModeChoice === "per_bag" ? "border-[var(--brand-accent)] bg-[#fdf6f3]" : "border-gray-200 bg-white hover:border-gray-300")}>
                    <p className="font-extrabold text-sm text-[var(--brand-primary)]">Pay by the bag</p>
                    <p className="text-xs text-gray-400 mt-0.5">Flat price per bag size</p>
                  </button>
                </div>
              </div>
            )}

            {!isBagMode ? (<>
            <div className="space-y-4">
              <div className="flex items-center justify-center gap-6 py-1">
                <button type="button"
                  onClick={() => setFormData(p => { const bags = Math.max(1, p.numBags - 1); return { ...p, numBags: bags, pounds: bagsToEstLbs(bags) } })}
                  disabled={formData.numBags <= 1}
                  className="w-12 h-12 rounded-full border-2 border-[var(--brand-primary)] text-[var(--brand-primary)] font-bold text-2xl flex items-center justify-center disabled:opacity-25 hover:bg-[var(--brand-primary)] hover:text-white transition-colors">
                  −
                </button>
                <div className="text-center min-w-[90px]">
                  <div className="text-6xl font-extrabold text-[var(--brand-primary)] leading-none tabular-nums">{formData.numBags}</div>
                  <div className="text-sm text-gray-400 mt-1.5 font-medium">{formData.numBags > 1 ? tf.bags : tf.bag}</div>
                </div>
                <button type="button"
                  onClick={() => setFormData(p => { const bags = p.numBags + 1; return { ...p, numBags: bags, pounds: bagsToEstLbs(bags) } })}
                  className="w-12 h-12 rounded-full border-2 border-[var(--brand-primary)] text-[var(--brand-primary)] font-bold text-2xl flex items-center justify-center hover:bg-[var(--brand-primary)] hover:text-white transition-colors">
                  +
                </button>
              </div>
              <div className="flex gap-2 justify-center flex-wrap">
                {[1, 2, 3, 4, 5].map((n) => (
                  <button key={n} type="button"
                    onClick={() => setFormData(p => ({ ...p, numBags: n, pounds: bagsToEstLbs(n) }))}
                    className={cn("px-4 py-1.5 rounded-full text-xs font-bold border-2 transition-all",
                      formData.numBags === n ? "bg-[var(--brand-primary)] border-[var(--brand-primary)] text-white" : "border-gray-200 text-gray-500 hover:border-[var(--brand-primary)]")}>
                    {n} {n > 1 ? tf.bags : tf.bag}
                  </button>
                ))}
              </div>
            </div>
            </>) : (<>
            <div className="space-y-2.5">
              {bagConfig.bagSizes.map((bag, bagIdx) => {
                const qty = bagQtys[bag.id] ?? 0
                return (
                  <div key={bag.id}
                    className={cn("flex items-center justify-between gap-3 rounded-2xl border-2 px-4 py-3 transition-all",
                      qty > 0 ? "border-[var(--brand-accent)] bg-[#fdf6f3]" : "border-gray-200 bg-white")}>
                    <div className="flex items-center gap-3 min-w-0">
                      <BagSizeIcon rank={bagIdx} total={bagConfig.bagSizes.length} className="text-[var(--brand-primary)]/60" />
                      <div className="min-w-0">
                        <p className="font-extrabold text-sm text-[var(--brand-primary)]">{bag.label}</p>
                        <p className="text-xs text-gray-400">${(bag.priceCents / 100).toFixed(2)} {tf.bag}</p>
                        {bag.description && <p className="text-xs text-gray-400 mt-0.5">{bag.description}</p>}
                      </div>
                    </div>
                    <div className="flex items-center gap-3 shrink-0">
                      <button type="button"
                        onClick={() => setBagQtys(p => ({ ...p, [bag.id]: Math.max(0, (p[bag.id] ?? 0) - 1) }))}
                        disabled={qty <= 0}
                        className="w-9 h-9 rounded-full border-2 border-[var(--brand-primary)] text-[var(--brand-primary)] font-bold text-lg flex items-center justify-center disabled:opacity-25 hover:bg-[var(--brand-primary)] hover:text-white transition-colors">
                        −
                      </button>
                      <span className="text-xl font-extrabold text-[var(--brand-primary)] tabular-nums min-w-[1.5rem] text-center">{qty}</span>
                      <button type="button"
                        onClick={() => setBagQtys(p => ({ ...p, [bag.id]: (p[bag.id] ?? 0) + 1 }))}
                        className="w-9 h-9 rounded-full border-2 border-[var(--brand-primary)] text-[var(--brand-primary)] font-bold text-lg flex items-center justify-center hover:bg-[var(--brand-primary)] hover:text-white transition-colors">
                        +
                      </button>
                    </div>
                  </div>
                )
              })}
              {totalBagQty === 0 && (
                <p className="text-xs text-amber-600 font-semibold text-center pt-1">Select at least one bag to continue.</p>
              )}
            </div>
            </>)}

            <div className="bg-[#fdf6f5] rounded-xl p-4">
              <div className="flex items-center justify-between">
                <div>
                  <p className="text-xs text-[var(--brand-primary)]/50 font-medium uppercase tracking-wide">{isBagMode ? "Bags Selected" : tw.estimatedWeight}</p>
                  <p className="text-sm font-bold text-[var(--brand-primary)]">{isBagMode ? `${totalBagQty} ${totalBagQty === 1 ? tf.bag : tf.bags}` : `~${formData.pounds} lbs`}</p>
                </div>
                <div className="text-right">
                  <p className="text-xs text-[var(--brand-primary)]/50 font-medium uppercase tracking-wide">{tf.preAuthEst}</p>
                  <p className="text-2xl font-extrabold text-[var(--brand-accent)]">${totalDisplay}</p>
                  {!isBagMode && <p className="text-xs text-gray-400">at {priceLabel}</p>}
                </div>
              </div>
            </div>

            <div className="space-y-6 border-t border-gray-100 pt-6">
              <div>
                <div className="flex items-center gap-1.5 mb-3">
                  <span className="w-5 h-5 rounded-full bg-[var(--brand-accent)] text-white text-[10px] font-bold flex items-center justify-center">1</span>
                  <h4 className="font-bold text-[var(--brand-primary)] text-sm">{tb.pickupDateTitle}</h4>
                  {timezone && (
                    <span className="text-[9px] font-bold text-gray-400 bg-[#f7f8fb] border border-gray-200 rounded-full px-2 py-0.5 uppercase tracking-wide">
                      {getTimezoneLabel(timezone)}
                    </span>
                  )}
                </div>
                {sameDayConfig.enabled && isBeforeSameDayCutoff(sameDayConfig.cutoffHour, timezone) && isSameDayEligible(new Date(), activeRoutes) && !isExcluded(new Date()) && (
                  <button
                    type="button"
                    onClick={() => {
                      const today = new Date()
                      setSameDay(true)
                      setFormData(p => ({ ...p, pickupDate: today, deliveryDate: today, pickupTimeWindow: p.pickupTimeWindow || "ASAP", deliveryTimeWindow: "Same day" }))
                    }}
                    className={`mb-4 flex items-center justify-between w-full rounded-xl border-2 px-4 py-3 text-left transition-colors ${
                      sameDay ? "border-[var(--brand-accent)] bg-[var(--brand-accent)]/10" : "border-amber-200 bg-amber-50 hover:bg-amber-100"
                    }`}
                  >
                    <span className="text-sm font-bold text-[#0D2240]">⚡ Same-day delivery available today</span>
                    <span className="text-sm font-bold text-[var(--brand-accent)]">+${(sameDayConfig.feeCents / 100).toFixed(2)}</span>
                  </button>
                )}
                <DateStrip selected={formData.pickupDate} onSelect={(d) => {
                  const isToday = d.toDateString() === new Date().toDateString()
                  if (!isToday) setSameDay(false)
                  setFormData(p => ({ ...p, pickupDate: d, deliveryDate: (isToday && sameDay) ? d : suggestDelivery(d) }))
                }} isAvailable={isPickupAvailable} tomorrow={tf.tomorrow} locale={locale} />
                {formData.pickupDate && <TimeSlotPicker value={formData.pickupTimeWindow} onChange={(v) => setFormData(p => ({ ...p, pickupTimeWindow: v }))} label={tf.availableTimeSlots} windows={getTimeWindowsForDate(formData.pickupDate, activeRoutes, "pickup")} />}
              </div>
              {formData.pickupDate && formData.pickupTimeWindow && (
                <div>
                  <div className="flex items-center gap-1.5 mb-3">
                    <span className="w-5 h-5 rounded-full bg-[var(--brand-accent)] text-white text-[10px] font-bold flex items-center justify-center">2</span>
                    <h4 className="font-bold text-[var(--brand-primary)] text-sm">{tb.deliveryDateTitle}</h4>
                    <span className="text-xs text-gray-400">— {tb.deliveryGapNote}</span>
                  </div>
                  <DateStrip selected={formData.deliveryDate} onSelect={(d) => setFormData(p => ({ ...p, deliveryDate: d }))} isAvailable={isDeliveryAvailable} tomorrow={tf.tomorrow} locale={locale} />
                  {formData.deliveryDate && <TimeSlotPicker value={formData.deliveryTimeWindow} onChange={(v) => setFormData(p => ({ ...p, deliveryTimeWindow: v }))} label={tf.availableTimeSlots} windows={getTimeWindowsForDate(formData.deliveryDate, activeRoutes, "delivery")} />}
                </div>
              )}
            </div>

            <Button className="w-full h-12 text-base font-bold bg-[var(--brand-primary)] hover:bg-[#1a3a5c] mt-2"
              disabled={!canStep1} onClick={() => setStep(2)}>
              {tf.continueDetergent}
            </Button>
          </div>
        )}

        {/* ── STEP 2: Detergent ── */}
        {step === 2 && (
          <div className="space-y-6">
            <div>
              <h3 className="text-xl font-extrabold text-[var(--brand-primary)] mb-1">{tf.detergentPreference}</h3>
              <p className="text-sm text-gray-400">{two.clothesWashedNote}</p>
            </div>
            <div className="space-y-2">
              {detergentOptions.map((opt) => (
                <label key={opt.id}
                  className={cn("flex items-center gap-3 p-4 rounded-2xl border-2 cursor-pointer transition-all",
                    formData.detergentId === opt.id ? "border-[var(--brand-accent)] bg-[#fdf6f3]" : "border-gray-100 bg-white hover:border-gray-200")}>
                  <div className={cn("w-5 h-5 rounded-full border-2 flex items-center justify-center shrink-0",
                    formData.detergentId === opt.id ? "border-[var(--brand-accent)] bg-[var(--brand-accent)]" : "border-gray-300")}>
                    {formData.detergentId === opt.id && <div className="w-2 h-2 rounded-full bg-white" />}
                  </div>
                  <input type="radio" className="sr-only" name="detergent" value={opt.id}
                    checked={formData.detergentId === opt.id}
                    onChange={() => setFormData(p => ({ ...p, detergentId: opt.id }))} />
                  <div className="flex-1">
                    <p className="font-semibold text-[var(--brand-primary)] text-sm">{optName(opt)}</p>
                    <p className="text-xs text-gray-400">{optDesc(opt)}</p>
                  </div>
                  {opt.price_cents === 0
                    ? <span className="text-[10px] font-bold text-green-600 bg-green-50 px-2 py-0.5 rounded-full">{tf.freeBadge}</span>
                    : <span className="text-[10px] font-bold text-[var(--brand-primary)] bg-[var(--brand-primary)]/10 px-2 py-0.5 rounded-full">+${(opt.price_cents / 100).toFixed(2)}{unitSuffix(opt.pricing_unit, locale)}</span>
                  }
                </label>
              ))}
            </div>
            {extraOptions.length > 0 && (
              <div className="space-y-2">
                {extraOptions.map((opt) => (
                  <label key={opt.id} className={cn("flex items-center gap-3 p-4 rounded-2xl border-2 cursor-pointer transition-all",
                    formData.selectedExtras[opt.id] ? "border-[var(--brand-accent)] bg-[#fdf6f3]" : "border-gray-100 bg-white hover:border-gray-200")}>
                    <Checkbox
                      checked={!!formData.selectedExtras[opt.id]}
                      onCheckedChange={(c) => setFormData(p => ({ ...p, selectedExtras: { ...p.selectedExtras, [opt.id]: c as boolean } }))}
                      className="shrink-0"
                    />
                    <div className="flex-1">
                      <p className="font-semibold text-[var(--brand-primary)] text-sm">{optName(opt)}</p>
                      <p className="text-xs text-gray-400">{optDesc(opt)}</p>
                    </div>
                    {opt.price_cents === 0
                      ? <span className="text-[10px] font-bold text-green-600 bg-green-50 px-2 py-0.5 rounded-full">{tf.freeBadge}</span>
                      : <span className="text-[10px] font-bold text-[var(--brand-primary)] bg-[var(--brand-primary)]/10 px-2 py-0.5 rounded-full">+${(opt.price_cents / 100).toFixed(2)}{unitSuffix(opt.pricing_unit, locale)}</span>
                    }
                  </label>
                ))}
              </div>
            )}

            {/* ── Comforter Add-On ── */}
            <div className="border-2 border-gray-100 rounded-2xl p-4 space-y-3">
              <div className="flex items-center justify-between">
                <div>
                  <h4 className="font-bold text-[var(--brand-primary)] text-sm">{tf.addComfortersTitle}</h4>
                  <p className="text-xs text-gray-400 mt-0.5">{tf.addComfortersSub}</p>
                </div>
                <button
                  type="button"
                  onClick={() => { setComforterAddon(v => !v); if (comforterAddon) setComforterQtys({ twin: 0, full: 0, queen: 0, king: 0 }) }}
                  className={`relative inline-flex h-6 w-11 shrink-0 rounded-full border-2 border-transparent transition-colors focus:outline-none ${comforterAddon ? "bg-[var(--brand-primary)]" : "bg-gray-200"}`}
                >
                  <span className={`pointer-events-none inline-block h-5 w-5 rounded-full bg-white shadow-lg ring-0 transition-transform ${comforterAddon ? "translate-x-5" : "translate-x-0"}`} />
                </button>
              </div>
              {comforterAddon && (
                <div className="space-y-2 pt-1">
                  {comforterPromo && (
                    <div className="bg-[var(--brand-accent)]/10 border border-[var(--brand-accent)]/20 rounded-xl px-3 py-2 flex items-center gap-2">
                      <span className="text-sm">🎉</span>
                      <p className="text-xs font-bold text-[var(--brand-accent)]">
                        Promo active — every comforter ${(comforterPromoCents / 100).toFixed(0)} any size
                      </p>
                    </div>
                  )}
                  {comforterSizesList.map(s => {
                    const qty   = comforterQtys[s.id as CSize]
                    const price = comforterPromo ? comforterPromoCents : s.cents
                    return (
                      <div key={s.id} className="flex items-center justify-between p-3 rounded-xl bg-[#f7f8fb] border border-gray-100">
                        <div>
                          <p className="font-semibold text-[var(--brand-primary)] text-sm">{s.label}</p>
                          <p className="text-xs text-gray-400">
                            {s.note} · <span className={comforterPromo && s.cents !== comforterPromoCents ? "text-[var(--brand-accent)] font-bold" : ""}>${(price / 100).toFixed(2)} ea</span>
                            {comforterPromo && s.cents > comforterPromoCents && (
                              <span className="ml-1 line-through text-gray-300">${(s.cents / 100).toFixed(2)}</span>
                            )}
                          </p>
                        </div>
                        <div className="flex items-center gap-2">
                          <button type="button"
                            onClick={() => setComforterQtys(q => ({ ...q, [s.id]: Math.max(0, q[s.id as CSize] - 1) }))}
                            className="w-7 h-7 rounded-full bg-gray-200 hover:bg-gray-300 text-sm font-bold flex items-center justify-center transition-colors">−</button>
                          <span className="w-5 text-center font-extrabold text-[var(--brand-primary)] text-sm">{qty}</span>
                          <button type="button"
                            onClick={() => setComforterQtys(q => ({ ...q, [s.id]: q[s.id as CSize] + 1 }))}
                            className="w-7 h-7 rounded-full bg-[var(--brand-primary)] hover:bg-[#1a3a5c] text-white text-sm font-bold flex items-center justify-center transition-colors">+</button>
                        </div>
                      </div>
                    )
                  })}
                  {comforterTotalCount > 0 && (
                    <p className="text-xs text-right font-bold text-[var(--brand-primary)] pt-1">
                      {comforterTotalCount} comforter{comforterTotalCount > 1 ? "s" : ""} added · +${(comforterSubtotalCents / 100).toFixed(2)}
                    </p>
                  )}
                </div>
              )}
            </div>
            <div>
              <h4 className="font-bold text-[var(--brand-primary)] text-sm mb-2">{tf.specialInstructionsLabel}</h4>
              <textarea
                value={formData.specialInstructions}
                onChange={e => setFormData(p => ({ ...p, specialInstructions: e.target.value.slice(0, 500) }))}
                placeholder={tf.specialInstructionsPlaceholder}
                rows={3}
                maxLength={500}
                className="w-full rounded-2xl border-2 border-gray-100 p-4 text-sm focus:outline-none focus:border-[var(--brand-accent)] resize-none"
              />
              <p className="text-[11px] text-gray-300 mt-1 text-right">{formData.specialInstructions.length}/500</p>
            </div>
            <div className="flex gap-3 pt-2">
              <Button variant="outline" className="flex-1 h-12 text-sm" onClick={() => setStep(1)}>{tf.back}</Button>
              <Button className="flex-[2] h-12 text-sm font-bold bg-[var(--brand-primary)] hover:bg-[#1a3a5c]" onClick={() => setStep(3)}>
                {tf.continueYourInfo}
              </Button>
            </div>
          </div>
        )}

        {/* ── STEP 3: Contact Info ── */}
        {step === 3 && (
          <div className="space-y-5">
            <div>
              <h3 className="text-xl font-extrabold text-[var(--brand-primary)] mb-1">{tf.whereToGo}</h3>
              <p className="text-sm text-gray-400">Enter your contact info and service address.</p>
            </div>
            <div className="space-y-4">
              {[
                { label: tf.fullName, key: "name", placeholder: "Jane Smith", type: "text" },
                { label: tf.email, key: "email", placeholder: "jane@example.com", type: "email" },
                { label: tf.phone, key: "phone", placeholder: "(407) 555-0100", type: "tel" },
              ].map(({ label, key, placeholder, type }) => (
                <div key={key} className="space-y-1.5">
                  <Label className="font-semibold text-[var(--brand-primary)] text-sm">{label}</Label>
                  <Input type={type} placeholder={placeholder}
                    value={(formData as Record<string, unknown>)[key] as string}
                    onChange={(e) => setFormData(p => ({ ...p, [key]: e.target.value }))}
                    onBlur={key === "email" ? handleEmailBlur : key === "phone" ? handlePhoneBlur : undefined}
                    className="h-12 border-gray-200 focus:border-[var(--brand-accent)] text-sm" />
                  {key === "email" && emailCheckState === "otp_sent" && (
                    <div className="rounded-xl bg-blue-50 border border-blue-100 p-4 space-y-3 mt-1">
                      <p className="text-sm font-semibold text-[var(--brand-primary)]">
                        👋 Welcome back! Enter the 6-digit code we sent to <span className="text-[var(--brand-accent)]">{formData.email}</span>
                      </p>
                      <div className="flex gap-2">
                        <Input
                          value={otpCode}
                          onChange={e => setOtpCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
                          placeholder="000000"
                          inputMode="numeric"
                          maxLength={6}
                          className="font-mono text-center text-lg tracking-widest h-11 border-blue-200 focus:border-[var(--brand-accent)] w-36"
                        />
                        <button
                          type="button"
                          onClick={verifyOtp}
                          disabled={otpCode.length < 6 || otpLoading}
                          className="flex-1 bg-[var(--brand-primary)] hover:bg-[#1a3a5c] disabled:opacity-40 text-white text-sm font-bold rounded-lg transition-colors px-4"
                        >
                          {otpLoading ? "Verifying…" : "Sign in →"}
                        </button>
                      </div>
                      {otpError && <p className="text-xs text-red-500">{otpError}</p>}
                      <button type="button" onClick={() => setEmailCheckState("idle")} className="text-xs text-gray-400 underline">
                        Continue without signing in
                      </button>
                    </div>
                  )}
                  {key === "email" && emailCheckState === "verified" && (
                    <div className="flex items-center gap-2 rounded-xl bg-green-50 border border-green-100 px-3 py-2 mt-1">
                      <CheckCircle2 className="h-4 w-4 text-green-600 shrink-0" />
                      <p className="text-sm text-green-700 font-semibold">Signed in — your info was pre-filled.</p>
                    </div>
                  )}
                </div>
              ))}

              {/* Pickup address */}
              <div className="space-y-2">
                <Label className="font-semibold text-[var(--brand-primary)] text-sm">Pickup Address</Label>
                <AddressAutocomplete
                  value={formData.pickupStreet}
                  onChange={street => setFormData(p => ({ ...p, pickupStreet: street }))}
                  onPlaceSelect={parts => setFormData(p => ({ ...p, pickupStreet: parts.street, pickupUnit: parts.unit || p.pickupUnit, pickupCity: parts.city, pickupState: parts.state, pickupZip: parts.zip }))}
                />
                <Input placeholder="Apt / Unit / Suite (optional)" value={formData.pickupUnit}
                  onChange={e => setFormData(p => ({ ...p, pickupUnit: e.target.value }))}
                  className="min-w-0 h-10 border-gray-200 focus:border-[var(--brand-accent)] text-sm" />
                <div className="grid gap-2 min-w-0" style={{ gridTemplateColumns: "2fr 1fr 2fr" }}>
                  <Input placeholder="City" value={formData.pickupCity}
                    onChange={(e) => setFormData(p => ({ ...p, pickupCity: e.target.value }))}
                    className="min-w-0 h-10 border-gray-200 focus:border-[var(--brand-accent)] text-sm" />
                  <Input placeholder="ST" maxLength={2} value={formData.pickupState}
                    onChange={(e) => setFormData(p => ({ ...p, pickupState: e.target.value.toUpperCase() }))}
                    className="min-w-0 h-10 border-gray-200 focus:border-[var(--brand-accent)] text-sm text-center uppercase" />
                  <Input placeholder="Zip" value={formData.pickupZip}
                    onChange={(e) => setFormData(p => ({ ...p, pickupZip: e.target.value }))}
                    className="min-w-0 h-10 border-gray-200 focus:border-[var(--brand-accent)] text-sm" />
                </div>
              </div>

              {/* Same address toggle */}
              <label className="flex items-center gap-2.5 cursor-pointer bg-blue-50 border border-blue-100 rounded-xl px-3 py-2.5">
                <Checkbox checked={formData.sameAddress} onCheckedChange={(c) => setFormData(p => ({ ...p, sameAddress: c as boolean }))} />
                <span className="text-sm text-gray-700 font-medium">Same address for pickup &amp; delivery</span>
              </label>

              {/* Delivery address (shown when different) */}
              {!formData.sameAddress && (
                <div className="space-y-2">
                  <Label className="font-semibold text-[var(--brand-primary)] text-sm">Delivery Address</Label>
                  <AddressAutocomplete
                    value={formData.deliveryStreet}
                    onChange={street => setFormData(p => ({ ...p, deliveryStreet: street }))}
                    onPlaceSelect={parts => setFormData(p => ({ ...p, deliveryStreet: parts.street, deliveryUnit: parts.unit || p.deliveryUnit, deliveryCity: parts.city, deliveryState: parts.state, deliveryZip: parts.zip }))}
                  />
                  <Input placeholder="Apt / Unit / Suite (optional)" value={formData.deliveryUnit}
                    onChange={e => setFormData(p => ({ ...p, deliveryUnit: e.target.value }))}
                    className="min-w-0 h-10 border-gray-200 focus:border-[var(--brand-accent)] text-sm" />
                  <div className="grid gap-2 min-w-0" style={{ gridTemplateColumns: "2fr 1fr 2fr" }}>
                    <Input placeholder="City" value={formData.deliveryCity}
                      onChange={(e) => setFormData(p => ({ ...p, deliveryCity: e.target.value }))}
                      className="min-w-0 h-10 border-gray-200 focus:border-[var(--brand-accent)] text-sm" />
                    <Input placeholder="ST" maxLength={2} value={formData.deliveryState}
                      onChange={(e) => setFormData(p => ({ ...p, deliveryState: e.target.value.toUpperCase() }))}
                      className="min-w-0 h-10 border-gray-200 focus:border-[var(--brand-accent)] text-sm text-center uppercase" />
                    <Input placeholder="Zip" value={formData.deliveryZip}
                      onChange={(e) => setFormData(p => ({ ...p, deliveryZip: e.target.value }))}
                      className="min-w-0 h-10 border-gray-200 focus:border-[var(--brand-accent)] text-sm" />
                  </div>
                </div>
              )}
            </div>
            <div className="flex gap-3 pt-2">
              <Button variant="outline" className="flex-1 h-12 text-sm" onClick={() => setStep(2)}>{tf.back}</Button>
              <Button className="flex-[2] h-12 text-sm font-bold bg-[var(--brand-primary)] hover:bg-[#1a3a5c]"
                disabled={!canStep3} onClick={() => setStep(4)}>
                {tf.continueConfirm}
              </Button>
            </div>
          </div>
        )}

        {/* ── STEP 4: Confirm ── */}
        {step === 4 && (
          <div className="space-y-5">
            <div>
              <h3 className="text-xl font-extrabold text-[var(--brand-primary)] mb-1">{tf.almostDone}</h3>
              <p className="text-sm text-gray-400">{tf.reviewOrder}</p>
            </div>

            <PromoCodeField
              serviceType="wash_only"
              subtotalCents={subtotalCents}
              onApply={(code, dc) => setPromo({ code, discountCents: dc })}
              onRemove={() => setPromo(null)}
              customerEmail={formData.email}
              customerPhone={formData.phone}
            />

            <AccountCreditAutoApply
              email={formData.email}
              subtotalCents={afterDiscountCents}
              currentCode={giftCard?.code ?? null}
              onApply={(code, dc) => setGiftCard({ code, discountCents: dc })}
              onRemove={() => setGiftCard(null)}
            />

            <GiftCardField
              subtotalCents={afterDiscountCents}
              onApply={(code, dc) => setGiftCard({ code, discountCents: dc })}
              onRemove={() => setGiftCard(null)}
            />

            {/* Tip selector */}
            {tipsEnabled && <div className="rounded-2xl border border-gray-200 p-4">
              <p className="text-sm font-bold text-[var(--brand-primary)] mb-3">Add a Tip <span className="text-gray-400 font-normal">(optional — shared among all staff)</span></p>
              <div className="flex gap-2 flex-wrap mb-3">
                {TIP_PRESETS.map(p => (
                  <button key={p.value} type="button"
                    onClick={() => setTipOption(p.value)}
                    className={`px-3 py-1.5 rounded-full text-sm font-bold border transition-colors ${tipOption === p.value ? "bg-[var(--brand-primary)] text-white border-[var(--brand-primary)]" : "bg-white text-gray-600 border-gray-200 hover:border-[var(--brand-primary)]"}`}>
                    {p.label}{p.value !== "none" && p.value !== "custom" ? ` · $${(calcTip(p.value, 0, afterDiscountCents) / 100).toFixed(2)}` : ""}
                  </button>
                ))}
              </div>
              {tipOption === "custom" && (
                <div className="relative max-w-[160px]">
                  <span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 font-bold">$</span>
                  <input type="number" min="0" step="0.50" placeholder="0.00"
                    className="w-full border border-gray-200 rounded-xl pl-7 pr-3 py-2 text-sm focus:outline-none focus:border-[var(--brand-accent)]"
                    onChange={e => setCustomTipCents(Math.round(parseFloat(e.target.value || "0") * 100))} />
                </div>
              )}
            </div>}

            <div className="rounded-2xl bg-[#fdf6f5] p-5 space-y-2.5 text-sm">
              {[
                { label: tf.labelService, value: "Wash Only (no folding)" },
                ...(isBagMode
                  ? [{ label: tf.labelBags, value: bagConfig.bagSizes.filter(b => (bagQtys[b.id] ?? 0) > 0).map(b => `${bagQtys[b.id]}x ${b.label}`).join(", ") }]
                  : [
                      { label: tf.labelRate, value: priceLabel },
                      { label: tf.labelEstWeight, value: `~${formData.pounds} lbs` },
                      { label: tf.labelBags, value: `${formData.numBags} ${formData.numBags > 1 ? tf.bags : tf.bag}` },
                    ]),
                { label: tw.detergentLabel, value: selectedDetergent?.name ?? "" },
                ...(selectedExtrasList.length > 0 ? [{ label: tf.labelExtras ?? "Extras", value: selectedExtrasList.map(e => e.name).join(", ") }] : []),
                ...(comforterTotalCount > 0 ? [{
                  label: "🛏️ Comforters",
                  value: comforterSizesList.filter(s => comforterQtys[s.id as CSize] > 0)
                    .map(s => `${s.label} ×${comforterQtys[s.id as CSize]}`).join(", ")
                    + ` · +$${(comforterSubtotalCents/100).toFixed(2)}`
                }] : []),
                { label: tf.labelPickup,   value: formData.pickupDate ? `${formatShortDate(formData.pickupDate, locale)} · ${formData.pickupTimeWindow}` : "" },
                { label: tf.labelDelivery, value: formData.deliveryDate ? `${formatShortDate(formData.deliveryDate, locale)} · ${formData.deliveryTimeWindow}` : "" },
                { label: "Pickup Address", value: buildAddr(formData.pickupStreet, formData.pickupUnit, formData.pickupCity, formData.pickupState, formData.pickupZip) },
                ...(!formData.sameAddress ? [{ label: "Delivery Address", value: buildAddr(formData.deliveryStreet, formData.deliveryUnit, formData.deliveryCity, formData.deliveryState, formData.deliveryZip) }] : []),
              ].map((row) => (
                <div key={row.label} className="flex justify-between gap-4">
                  <span className="text-gray-400 shrink-0">{row.label}</span>
                  <span className="font-medium text-[var(--brand-primary)] text-right">{row.value}</span>
                </div>
              ))}
              {promo && (
                <div className="flex justify-between gap-4 text-green-700">
                  <span className="shrink-0">{tf.promo} ({promo.code})</span>
                  <span className="font-semibold">−${(discountCents / 100).toFixed(2)}</span>
                </div>
              )}
              {giftCard && giftCardDiscountCents > 0 && (
                <div className="flex justify-between gap-4 text-purple-700">
                  <span className="shrink-0">🎁 {giftCard.code === "ACCOUNT-CREDIT" ? "Account credit" : `Gift card (${giftCard.code})`}</span>
                  <span className="font-semibold">−${(giftCardDiscountCents / 100).toFixed(2)}</span>
                </div>
              )}
              <div className="border-t border-[var(--brand-primary)]/10 pt-2.5 flex justify-between font-extrabold text-base">
                <span className="text-[var(--brand-primary)]">{tf.estimatedTotal}</span>
                <span className="text-[var(--brand-accent)]">${totalDisplay}</span>
              </div>
              <p className="text-[10px] text-gray-400">{two.estimatedTotalNote}</p>
            </div>

            {/* ── Required agreements + signature ── */}
            <div className="rounded-2xl border-2 border-[var(--brand-accent)]/25 bg-[#fdf6f5]/60 p-4 space-y-3">
              {/* Terms */}
              <label className={`flex items-start gap-3 cursor-pointer rounded-xl border-2 p-3 transition-all ${formData.agreedToTerms ? "border-green-300 bg-green-50" : "border-dashed border-gray-300 bg-white hover:border-[var(--brand-accent)]/50"}`}>
                <Checkbox checked={formData.agreedToTerms} onCheckedChange={(c) => setFormData(p => ({ ...p, agreedToTerms: c as boolean }))} className="mt-0.5 shrink-0" />
                <span className="text-sm text-gray-700 leading-relaxed">
                  {tw.agreeWeightTerms}
                  {!formData.agreedToTerms && <span className="ml-1.5 text-[var(--brand-accent)] font-bold text-[11px]">← required</span>}
                </span>
              </label>

              {/* SMS consent */}
              <label className={`flex items-start gap-3 cursor-pointer rounded-xl border-2 p-3 transition-all ${formData.smsConsent ? "border-green-300 bg-green-50" : "border-dashed border-gray-300 bg-white hover:border-[var(--brand-accent)]/50"}`}>
                <Checkbox checked={formData.smsConsent} onCheckedChange={(c) => setFormData(p => ({ ...p, smsConsent: c as boolean }))} className="mt-0.5 shrink-0" />
                <span className="text-sm text-gray-700 leading-relaxed">
                  <strong>{tf.smsConsentBold}</strong>{tf.smsConsentSuffix}
                  {!formData.smsConsent && <span className="ml-1.5 text-[var(--brand-accent)] font-bold text-[11px]">← required</span>}
                </span>
              </label>

              {/* Electronic signature */}
              <div className="space-y-1.5 pt-1">
                <div className="flex items-center justify-between">
                  <Label className="font-extrabold text-[var(--brand-primary)] text-sm">
                    {tf.signatureLabel} <span className="text-[var(--brand-accent)]">*</span>
                  </Label>
                  {formData.signature.trim()
                    ? <span className="text-[10px] font-bold text-green-600 uppercase tracking-wide">✓ Signed</span>
                    : <span className="text-[10px] font-bold text-[var(--brand-accent)] uppercase tracking-wide">Required</span>
                  }
                </div>
                <div className={`rounded-xl border-2 transition-all ${formData.signature.trim() ? "border-green-300 bg-green-50" : "border-dashed border-gray-300 bg-white"}`}>
                  <Input placeholder={tf.signaturePlaceholder} value={formData.signature}
                    onChange={(e) => setFormData(p => ({ ...p, signature: e.target.value }))}
                    className="h-13 font-serif text-xl italic border-0 bg-transparent focus-visible:ring-0 shadow-none" />
                </div>
                <p className="text-xs text-gray-500 font-semibold">{tf.signatureNote}</p>
              </div>
            </div>

            <div className="flex gap-3 pt-2">
              <Button variant="outline" className="flex-1 h-12 text-sm" onClick={() => setStep(3)}>{tf.back}</Button>
              <Button className="flex-[2] h-12 text-sm font-bold bg-[var(--brand-primary)] hover:bg-[#1a3a5c]"
                disabled={!canStep4} onClick={() => setStep("payment")}>
                {tf.proceedToPayment}
              </Button>
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  )
}
