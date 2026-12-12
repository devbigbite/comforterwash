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
import Checkout from "./checkout"
import { Checkbox } from "@/components/ui/checkbox"
import { PromoCodeField } from "@/components/promo-code-field"
import { GiftCardField } from "@/components/gift-card-field"
import { AccountCreditAutoApply } from "@/components/account-credit-auto-apply"
import { getExcludedDates } from "@/app/actions/holidays"
import { getPricingConfig, type PricingConfig, getWashFoldBagConfig, type WashFoldBagConfig } from "@/app/actions/pricing"
import { getMonthlyPlanEnabled, getRecurringEnabled, getRecurringOptinEnabled, getComforterPromo, getFreePickupDeliveryLineEnabled, getZonePricing, type ZonePricing } from "@/app/actions/settings"
import { getServiceOptions, type ServiceOption } from "@/app/actions/service-options"
import { getCustomerPreferences, saveCustomerPreferences } from "@/app/actions/customer-preferences"
import { effectivePrice, effectivePriceForOrder, isSaleActive, unitSuffix } from "@/lib/service-option-utils"
import { getTipsEnabled, getDeliveryFeeSettings } from "@/app/actions/settings"
import { calcDeliveryFee, calcTip, TIP_PRESETS, type TipOption, type DeliveryFeeConfig } from "@/lib/checkout-fees"
import { isOnOrAfterMinPickup, isBeforeSameDayCutoff } from "@/lib/pickup-cutoff"
import { isPickupDay, isDeliveryDay, getEarliestRouteDelivery, getTimeWindowsForDate, getAllTimeWindows, isSameDayEligible, type Route, type TimeWindow } from "@/lib/route-availability"
import { getActiveRoutes } from "@/app/actions/routes"
import { getSameDayConfig, type SameDayConfig } from "@/app/actions/same-day"
import { getTimezoneLabel } from "@/lib/timezone-label"
import { useLang } from "@/components/lang-provider"
import { AddressAutocomplete } from "@/components/address-autocomplete"
import { BagSizeIcon } from "@/components/bag-size-icon"
import { dayAbbr, monthAbbr, weekdayFull, formatShortDate } from "@/lib/i18n-date"
import type { Locale } from "@/lib/i18n"

// ─── constants ───────────────────────────────────────────────────────────────
// Per-bag weight estimate used to pre-fill pounds from bag count — kept at 18,
// matching the 18 lb order minimum, since a typical bag actually weighs ~18 lbs
// in practice. Matches wash-only-form.tsx.
const LBS_PER_BAG = 18

// Dynamic — overwritten on mount from Supabase
let MIN_POUNDS = 18
let FREQ_CENTS = { one_time: 240, weekly: 215, biweekly: 215 }

// ── Comforter add-on (same prices as standalone comforter booking) ─────────────
type CSize = "twin" | "full" | "queen" | "king"
let COMFORTER_CENTS: Record<CSize, number> = { twin: 2900, full: 3300, queen: 3800, king: 4300 }
let COMFORTER_PROMO_CENTS = 3300
// Labels/notes are overridden at render time from translations
const COMFORTER_SIZE_DEFS: { id: CSize; label: string; note: string }[] = [
  { id: "twin",  label: "Twin",  note: 'Up to 50″×70″' },
  { id: "full",  label: "Full",  note: 'Up to 54″×75″' },
  { id: "queen", label: "Queen", note: 'Up to 60″×80″' },
  { id: "king",  label: "King",  note: 'Up to 108″×90″' },
]
function buildComforterSizes() {
  return COMFORTER_SIZE_DEFS.map(s => ({ ...s, cents: COMFORTER_CENTS[s.id] }))
}

function buildFreqPricing() {
  return {
    one_time: { cents: FREQ_CENTS.one_time, label: `$${(FREQ_CENTS.one_time / 100).toFixed(2)}/lb` },
    weekly:   { cents: FREQ_CENTS.weekly,   label: `$${(FREQ_CENTS.weekly   / 100).toFixed(2)}/lb` },
    biweekly: { cents: FREQ_CENTS.biweekly, label: `$${(FREQ_CENTS.biweekly / 100).toFixed(2)}/lb` },
  }
}

function bagsToEstLbs(bags: number) {
  return Math.max(bags * LBS_PER_BAG, MIN_POUNDS)
}

// ─── weekday schedule helpers ────────────────────────────────────────────────
// Day/month display strings are locale-aware — see lib/i18n-date.ts —
// rather than hardcoded to one language regardless of the site's EN/ES toggle.
const WEEKDAYS = [
  { id: "monday",    num: 1 },
  { id: "tuesday",   num: 2 },
  { id: "wednesday", num: 3 },
  { id: "thursday",  num: 4 },
  { id: "friday",    num: 5 },
  { id: "saturday",  num: 6 },
]

function getValidDeliveryDays(pickupDayId: string): string[] {
  const pickup = WEEKDAYS.find(d => d.id === pickupDayId)
  if (!pickup) return []
  const minGap = pickupDayId === "friday" ? 3 : pickupDayId === "saturday" ? 3 : 2
  return WEEKDAYS.filter(d => {
    const gap = d.num > pickup.num ? d.num - pickup.num : 7 - pickup.num + d.num
    return gap >= minGap
  }).map(d => d.id)
}

function nextOccurrence(dayId: string, after?: Date): Date {
  const dayNums: Record<string, number> = {
    monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6
  }
  const target = dayNums[dayId]
  const base = after ? new Date(after) : new Date()
  base.setHours(0, 0, 0, 0)
  const todayNum = base.getDay()
  let diff = target - todayNum
  if (diff <= 0) diff += 7
  const result = new Date(base)
  result.setDate(base.getDate() + diff)
  return result
}

function firstDeliveryDate(pickupDate: Date, deliveryDayId: string, pickupDayId: string): Date {
  const minGap = pickupDayId === "friday" ? 3 : pickupDayId === "saturday" ? 3 : 2
  const earliest = new Date(pickupDate)
  earliest.setDate(earliest.getDate() + minGap)
  const candidate = nextOccurrence(deliveryDayId, new Date(pickupDate))
  return candidate >= earliest ? candidate : nextOccurrence(deliveryDayId, earliest)
}

// ─── sub-components ──────────────────────────────────────────────────────────
function DateStrip({
  selected, onSelect, isAvailable, tomorrow, locale,
}: {
  selected: Date | undefined
  onSelect: (d: Date) => void
  isAvailable: (d: Date) => boolean
  tomorrow: string
  locale: Locale
}) {
  const today = new Date()
  today.setHours(0, 0, 0, 0)
  const dates = Array.from({ length: 28 }, (_, i) => {
    const d = new Date(today)
    d.setDate(today.getDate() + i + 1)
    return d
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
            className={cn(
              "px-6 py-2.5 rounded-xl font-bold text-sm transition-all",
              value === w.label ? "bg-[var(--brand-accent)] text-white shadow-sm" : "bg-gray-100 text-gray-600 hover:bg-gray-200"
            )}>
            {w.label}
          </button>
        ))}
      </div>
    </div>
  )
}

function WeekdayPicker({
  label, value, available, onChange, note, accent = "coral", locale,
}: {
  label: string
  value: string
  available: string[]
  onChange: (id: string) => void
  note?: string
  accent?: "coral" | "navy"
  locale: Locale
}) {
  const selClass = accent === "navy"
    ? "bg-[var(--brand-primary)] border-[var(--brand-primary)] text-white shadow-md scale-105"
    : "bg-[var(--brand-accent)] border-[var(--brand-accent)] text-white shadow-md scale-105"
  return (
    <div>
      <p className="text-[11px] font-bold text-gray-400 uppercase tracking-widest mb-3">{label}</p>
      <div className="flex gap-2 flex-wrap">
        {WEEKDAYS.map(d => {
          const isAvail = available.includes(d.id)
          const isSel   = value === d.id
          return (
            <button key={d.id} type="button" disabled={!isAvail} onClick={() => onChange(d.id)}
              className={cn(
                "w-12 h-12 rounded-2xl text-sm font-extrabold border-2 transition-all duration-150 flex flex-col items-center justify-center gap-0.5",
                isSel   ? selClass
                : isAvail ? "bg-white border-gray-200 text-[var(--brand-primary)] hover:border-gray-400 hover:shadow-sm"
                : "bg-gray-50 border-gray-100 text-gray-300 cursor-not-allowed"
              )}>
              {dayAbbr(locale, d.num)}
            </button>
          )
        })}
      </div>
      {note && <p className="text-[10px] text-gray-400 mt-2 flex items-center gap-1"><span>ℹ️</span>{note}</p>}
    </div>
  )
}

// ─── main component ───────────────────────────────────────────────────────────
export function WashFoldForm({ initialPricing, topSlot, initialMonthlyPlanEnabled, initialRecurringEnabled, initialBagConfig, timezone }: { initialPricing?: PricingConfig; topSlot?: ReactNode; initialMonthlyPlanEnabled?: boolean; initialRecurringEnabled?: boolean; initialBagConfig?: WashFoldBagConfig; timezone?: string }) {
  const { translations: tr, locale } = useLang()
  const tf = tr.form
  const tw = tr.washFoldForm

  // Helper: return Spanish text if available and locale is es, else English
  function optName(opt: ServiceOption) { return (locale === "es" && opt.name_es) ? opt.name_es : opt.name }
  function optDesc(opt: ServiceOption) { return (locale === "es" && opt.description_es) ? opt.description_es : opt.description }

  const STEPS = [
    { id: 1, label: tf.stepService },
    { id: 2, label: tf.stepAddOns },
    { id: 3, label: tf.stepYourInfo },
    { id: 4, label: tf.stepConfirm },
  ]

  const [detergentOptions, setDetergentOptions] = useState<ServiceOption[]>([])
  const [comforterAddon, setComforterAddon] = useState(false)
  const [comforterQtys, setComforterQtys] = useState<Record<CSize, number>>({ twin: 0, full: 0, queen: 0, king: 0 })
  const [comforterSizesList, setComforterSizesList] = useState(buildComforterSizes())
  const [comforterPromo, setComforterPromo] = useState(false)
  const [comforterPromoCents, setComforterPromoCents] = useState(COMFORTER_PROMO_CENTS)
  const [extraOptions, setExtraOptions] = useState<ServiceOption[]>([])
  const [accessoryOptions, setAccessoryOptions] = useState<ServiceOption[]>([])
  // Seed module-level vars from server-side prop to avoid flash of wrong prices
  if (initialPricing) {
    FREQ_CENTS = { one_time: initialPricing.washFoldOneTimeCents, weekly: initialPricing.washFoldSubCents, biweekly: initialPricing.washFoldSubCents }
    MIN_POUNDS = initialPricing.washFoldMinLbs
  }
  const [freqPricing, setFreqPricing] = useState(buildFreqPricing())
  const [zonePricing, setZonePricing] = useState<ZonePricing | null>(null)
  const [minLbs, setMinLbs] = useState(MIN_POUNDS)
  // Tenant-configurable subscription commitment (Admin > Pricing > Wash & Fold).
  // 0 means no minimum -- cancel anytime, nothing shown as a commitment.
  const [subMinPickups, setSubMinPickups] = useState(3)

  // ── Wash & Fold "per_bag" pricing (per-tenant, opt-in — see app/actions/pricing.ts) ──
  // Seeded from the server-resolved prop when available so the first paint
  // already matches the tenant's real mode (per_lb / per_bag / both) --
  // without this, the form briefly rendered the old per_lb layout and then
  // jumped to the correct one a beat later once the client-side fetch below
  // resolved. Falls back to per_lb (today's default) until that fetch
  // resolves for the rare caller that doesn't pass it.
  const initialActiveBagConfig = initialBagConfig
    ? { ...initialBagConfig, bagSizes: initialBagConfig.bagSizes.filter(b => b.enabled) }
    : { mode: "per_lb" as const, bagSizes: [] }
  const [bagConfig, setBagConfig] = useState<WashFoldBagConfig>(initialActiveBagConfig)
  const [bagQtys, setBagQtys] = useState<Record<string, number>>(() => {
    if ((initialActiveBagConfig.mode === "per_bag" || initialActiveBagConfig.mode === "both") && initialActiveBagConfig.bagSizes.length > 0) {
      return { [initialActiveBagConfig.bagSizes[0].id]: 1 }
    }
    return {}
  })
  // When the tenant's mode is "both", the customer picks per-pound or
  // per-bag up front; this only matters in that mode (defaults to per_lb,
  // the safest choice since most tenants never configure bag pricing at all).
  const [bothModeChoice, setBothModeChoice] = useState<"per_lb" | "per_bag">("per_lb")
  const isBagMode = bagConfig.bagSizes.length > 0 && (
    bagConfig.mode === "per_bag" || (bagConfig.mode === "both" && bothModeChoice === "per_bag")
  )
  const totalBagQty = Object.values(bagQtys).reduce((a, b) => a + b, 0)
  const bagSubtotalCents = bagConfig.bagSizes.reduce((sum, b) => sum + (bagQtys[b.id] ?? 0) * b.priceCents, 0)

  // Tenants who offer BOTH per-pound and per-bag pricing get one upfront,
  // impossible-to-miss "What's your preferred system?" choice (Per Pound /
  // Per Bag / Monthly Subscription) instead of discovering the pay-by-bag
  // toggle buried after the frequency cards. Tenants who only offer one
  // pricing method never see this extra step — nothing changes for them.
  const showsSystemPicker = bagConfig.mode === "both"
  const [systemChoice, setSystemChoice] = useState<"per_lb" | "per_bag" | "monthly" | null>(null)
  const showTierAndBookingForm = !showsSystemPicker || (systemChoice !== null && systemChoice !== "monthly")

  const [step, setStep] = useState<1 | 2 | 3 | 4 | "payment">(1)
  const [serviceMode, setServiceMode] = useState<"paygo" | "subscription">("paygo")
  const [subscribeType, setSubscribeType] = useState<"weekly" | "biweekly" | "monthly">("weekly")
  const [monthlyPlanEnabled, setMonthlyPlanEnabled] = useState(initialMonthlyPlanEnabled ?? true)
  const [recurringEnabled, setRecurringEnabled] = useState(initialRecurringEnabled ?? true)
  const [recurOptinEnabled, setRecurOptinEnabled] = useState(false)
  const [recurOpt, setRecurOpt] = useState<"none" | "weekly" | "biweekly">("none")
  const [formData, setFormData] = useState({
    name: "", email: "", phone: "",
    pickupStreet: "", pickupUnit: "", pickupCity: "", pickupState: "FL", pickupZip: "",
    sameAddress: true,
    deliveryStreet: "", deliveryUnit: "", deliveryCity: "", deliveryState: "FL", deliveryZip: "",
    pickupDate:          undefined as Date | undefined,
    deliveryDate:        undefined as Date | undefined,
    pickupTimeWindow:    "",
    deliveryTimeWindow:  "",
    recurringPickupDay:      "",
    recurringPickupTime:     "",
    recurringDeliveryDay:    "",
    recurringDeliveryTime:   "",
    numBags:     1,
    pounds:      bagsToEstLbs(1),
    frequency:   "one_time" as "one_time" | "weekly" | "biweekly",
    detergentId:    "" as string,
    selectedExtras: {} as Record<string, boolean>,
    hangerItemsNote: "",  // free text: which items to place on hangers, shown only when the "Hangers" accessory is checked
    specialInstructions: "",
    savePreferencesForFuture: true,
    signature:        "",
    agreedToTerms:    false,
    smsConsent:       false,
  })

  const [excludedDates, setExcludedDates] = useState<Set<string>>(new Set())
  const [activeRoutes, setActiveRoutes] = useState<Route[]>([])
  const [sameDayConfig, setSameDayConfig] = useState<SameDayConfig>({ enabled: false, feeCents: 0, cutoffHour: 12 })
  const [sameDay, setSameDay] = useState(false)
  const [promo, setPromo] = useState<{ code: string; discountCents: number } | null>(null)
  const [giftCard, setGiftCard] = useState<{ code: string; discountCents: number } | null>(null)
  const [tipOption, setTipOption] = useState<TipOption>("none")
  const [tipsEnabled, setTipsEnabled] = useState(true)
  // Default false: showing it before the setting loads made it flash, then vanish, when the tenant has it turned off.
  const [freePickupDeliveryLineEnabled, setFreePickupDeliveryLineEnabled] = useState(false)
  const [customTipCents, setCustomTipCents] = useState(0)
  const [feeConfig, setFeeConfig] = useState<DeliveryFeeConfig>({ comforterCents: 0, washFoldCents: 0, washOnlyCents: 0 })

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
    // Only re-fetch client-side when the caller didn't already pass the
    // server-resolved value -- re-running this unconditionally on every
    // mount is what caused the Monthly plan card to flash true, then
    // disappear a beat later for any tenant with it turned off.
    if (initialMonthlyPlanEnabled === undefined) getMonthlyPlanEnabled().then(setMonthlyPlanEnabled)
    if (initialRecurringEnabled === undefined) getRecurringEnabled().then(setRecurringEnabled)
    getRecurringOptinEnabled().then(setRecurOptinEnabled)
    getComforterPromo().then(setComforterPromo)
    getDeliveryFeeSettings().then(s => setFeeConfig(s))
    getTipsEnabled().then(setTipsEnabled)
    getFreePickupDeliveryLineEnabled().then(setFreePickupDeliveryLineEnabled)
    getZonePricing().then(setZonePricing)
    getPricingConfig().then(cfg => {
      FREQ_CENTS = { one_time: cfg.washFoldOneTimeCents, weekly: cfg.washFoldSubCents, biweekly: cfg.washFoldSubCents }
      MIN_POUNDS = cfg.washFoldMinLbs
      COMFORTER_CENTS = { twin: cfg.comforterTwinCents, full: cfg.comforterFullCents, queen: cfg.comforterQueenCents, king: cfg.comforterKingCents }
      setFreqPricing(buildFreqPricing())
      setMinLbs(cfg.washFoldMinLbs)
      setSubMinPickups(cfg.washFoldSubMinPickups)
      setComforterSizesList(buildComforterSizes())
    })
    // Only re-fetch client-side when the caller didn't already pass the
    // server-resolved config -- same reasoning as the monthly-plan flag
    // above, and for the same reason: re-running this unconditionally
    // flashed the wrong pricing mode for a beat on every load.
    if (!initialBagConfig) {
      getWashFoldBagConfig().then(cfg => {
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
    }
    Promise.all([getServiceOptions("detergent"), getServiceOptions("extra"), getServiceOptions("accessory")]).then(([dets, exts, accs]) => {
      setDetergentOptions(dets)
      setExtraOptions(exts)
      setAccessoryOptions(accs)
      if (dets.length > 0) setFormData(f => ({ ...f, detergentId: dets[0].id }))
      if (exts.length > 0 || accs.length > 0) {
        const init: Record<string, boolean> = {}
        exts.forEach(e => { init[e.id] = false })
        accs.forEach(a => { init[a.id] = false })
        setFormData(f => ({ ...f, selectedExtras: init }))
      }
    })
  }, [])

  const isRecurring  = formData.frequency !== "one_time"

  const selectedDetergent   = detergentOptions.find(d => d.id === formData.detergentId)
  const visibleExtraOptions = selectedDetergent?.is_hypoallergenic
    ? extraOptions.filter(e => e.is_hypoallergenic)
    : extraOptions
  const selectedExtrasList  = visibleExtraOptions.filter(e => formData.selectedExtras[e.id])
  const qty = { pounds: formData.pounds, items: formData.numBags, loads: formData.numBags }
  const extrasCents         = (selectedDetergent ? effectivePriceForOrder(selectedDetergent, qty) : 0) + selectedExtrasList.reduce((s, e) => s + effectivePriceForOrder(e, qty), 0)

  // Zone pricing (e.g. Lake Nona): a pickup ZIP on the zone list gets the zone's
  // per-lb rate (never higher than the regular rate) and, if configured, no delivery fee.
  const zoneMatch = !!zonePricing && zonePricing.zips.includes((formData.pickupZip || "").trim().slice(0, 5))
  const regularPricePerLbCents = freqPricing[formData.frequency as keyof typeof freqPricing].cents
  const pricePerLbCents = zoneMatch && zonePricing ? Math.min(regularPricePerLbCents, zonePricing.washFoldCents) : regularPricePerLbCents
  // Bag mode is a flat total for whatever sizes/quantities the customer
  // picked — no per-lb rate, no lb minimum (a bag is a bag).
  const baseCents       = isBagMode ? bagSubtotalCents : Math.max(formData.pounds * pricePerLbCents, minLbs * pricePerLbCents)
  const comforterTotalCount = comforterAddon ? Object.values(comforterQtys).reduce((a, b) => a + b, 0) : 0
  const comforterSubtotalCents = comforterAddon
    ? comforterPromo
      ? comforterTotalCount * comforterPromoCents
      : comforterSizesList.reduce((acc, s) => acc + comforterQtys[s.id as CSize] * s.cents, 0)
    : 0
  const laundrySubtotalCents = baseCents + extrasCents
  const subtotalCents    = laundrySubtotalCents + comforterSubtotalCents
  const discountCents    = promo ? Math.min(promo.discountCents, subtotalCents) : 0
  const afterDiscountCents = subtotalCents - discountCents
  const deliveryFeeCents = zoneMatch && zonePricing?.freeDelivery ? 0 : calcDeliveryFee(feeConfig, "wash_fold")
  const sameDayFeeCents  = sameDay ? sameDayConfig.feeCents : 0
  const tipCents         = calcTip(tipOption, customTipCents, afterDiscountCents)
  const totalBeforeGiftCardCents = afterDiscountCents + deliveryFeeCents + sameDayFeeCents + tipCents
  // Stripe requires a minimum charge (~$0.50) — a gift card can cover the
  // rest of an order but never zero it out entirely.
  const giftCardDiscountCents = giftCard ? Math.min(giftCard.discountCents, Math.max(0, totalBeforeGiftCardCents - 50)) : 0
  const totalCents       = totalBeforeGiftCardCents - giftCardDiscountCents
  // Bag-mode pricing is a flat, known-in-advance total — no weight
  // uncertainty to buffer for, unlike per-lb where the scale reading can
  // come in over the estimate. Only the per-lb path gets the 1.10x cushion.
  const preAuthCentsRaw  = Math.ceil(((laundrySubtotalCents - discountCents + deliveryFeeCents) * (isBagMode ? 1 : 1.10))) + comforterSubtotalCents + tipCents + sameDayFeeCents
  const preAuthCents     = Math.max(50, preAuthCentsRaw - giftCardDiscountCents)
  const totalDisplay     = (totalCents / 100).toFixed(2)
  const priceLabel      = freqPricing[formData.frequency as keyof typeof freqPricing].label

  const isExcluded = (d: Date) => excludedDates.has(d.toISOString().split("T")[0])
  const isWeekday  = (d: Date) => d.getDay() >= 1 && d.getDay() <= 5

  const isPickupAvailable = (d: Date) => {
    if (isExcluded(d) || !isOnOrAfterMinPickup(d, timezone)) return false
    if (activeRoutes.length === 0) return isWeekday(d)
    return isPickupDay(d, activeRoutes)
  }

  // Holiday shift: when the next day is a closed holiday that would have been a
  // delivery day (e.g. Thanksgiving Thursday), the open day right before it
  // (Wednesday) is allowed as a delivery date so customers aren't pushed past it.
  const isHolidayShiftDay = (d: Date) => {
    if (isExcluded(d) || d.getDay() === 0) return false
    const next = new Date(d); next.setDate(next.getDate() + 1)
    if (!isExcluded(next)) return false
    return activeRoutes.length > 0 ? isDeliveryDay(next, activeRoutes) : isWeekday(next)
  }

  const isDeliveryAvailable = (d: Date) => {
    if (isExcluded(d)) return false
    const available = activeRoutes.length > 0 ? isDeliveryDay(d, activeRoutes) : isWeekday(d)
    if (!available) {
      if (isHolidayShiftDay(d) && formData.pickupDate) {
        const dayAfterPickup = new Date(formData.pickupDate); dayAfterPickup.setHours(0, 0, 0, 0)
        dayAfterPickup.setDate(dayAfterPickup.getDate() + 1)
        const dd = new Date(d); dd.setHours(0, 0, 0, 0)
        return dd >= dayAfterPickup
      }
      return false
    }
    if (formData.pickupDate) {
      // Same turnaround rule the auto-suggested delivery date is computed
      // with (getEarliestRouteDelivery) -- previously this used a flat
      // pickup+2 minimum regardless of which days actually have a delivery
      // route, so e.g. a Saturday pickup showed Monday as pickable in the
      // calendar even on locations where Monday isn't a real delivery day
      // (clothes aren't processed until Monday night), even though the
      // auto-suggested date correctly skipped ahead to Tuesday.
      const min = getEarliestRouteDelivery(formData.pickupDate, activeRoutes)
      min.setHours(0, 0, 0, 0)
      return d >= min
    }
    return true
  }

  const today = new Date()
  const sameDayAvailableToday =
    sameDayConfig.enabled &&
    isBeforeSameDayCutoff(sameDayConfig.cutoffHour, timezone) &&
    isSameDayEligible(today, activeRoutes) &&
    !isExcluded(today)

  const handlePickupSelect = (date: Date) => {
    const isToday = date.toDateString() === today.toDateString()
    if (!isToday) setSameDay(false)
    let delv = isToday && sameDay ? date : getEarliestRouteDelivery(date, activeRoutes)
    // Never auto-suggest a closed holiday: use the open day just before it
    // (if it's after pickup), otherwise the next open delivery day after it.
    if (!(isToday && sameDay) && isExcluded(delv)) {
      const prev = new Date(delv); prev.setDate(prev.getDate() - 1)
      const pk = new Date(date); pk.setHours(0, 0, 0, 0)
      prev.setHours(0, 0, 0, 0)
      if (prev > pk && prev.getDay() !== 0 && !isExcluded(prev)) {
        delv = prev
      } else {
        const nx = new Date(delv)
        for (let i = 0; i < 30 && (isExcluded(nx) || nx.getDay() === 0 || (activeRoutes.length > 0 && !isDeliveryDay(nx, activeRoutes))); i++) nx.setDate(nx.getDate() + 1)
        delv = nx
      }
    }
    setFormData(p => ({ ...p, pickupDate: date, deliveryDate: delv }))
  }

  function selectSameDay() {
    setSameDay(true)
    setFormData(p => ({
      ...p,
      pickupDate: today,
      deliveryDate: today,
      pickupTimeWindow: p.pickupTimeWindow || "ASAP",
      deliveryTimeWindow: "Same day",
    }))
  }

  const firstPickup   = formData.recurringPickupDay ? nextOccurrence(formData.recurringPickupDay) : undefined
  const firstDelivery = (firstPickup && formData.recurringDeliveryDay && formData.recurringPickupDay)
    ? firstDeliveryDate(firstPickup, formData.recurringDeliveryDay, formData.recurringPickupDay)
    : undefined

  // Recurring pickup/delivery day pickers must respect the SAME active routes
  // as the one-time date strip — previously they always offered every weekday
  // regardless of which days actually have a route configured, so a customer
  // could "successfully" pick a recurring day with no route to serve it.
  // Falls back to all weekdays while routes are still loading (activeRoutes
  // empty), matching isPickupAvailable/isDeliveryAvailable's own fallback.
  const availablePickupDays = activeRoutes.length > 0
    ? Array.from(new Set(activeRoutes.filter(r => r.active).flatMap(r => r.pickup_days ?? [])))
    : WEEKDAYS.map(d => d.id)
  const routeDeliveryDays = activeRoutes.length > 0
    ? Array.from(new Set(activeRoutes.filter(r => r.active).flatMap(r => r.delivery_days ?? [])))
    : WEEKDAYS.map(d => d.id)
  const validDeliveryDays = formData.recurringPickupDay
    ? getValidDeliveryDays(formData.recurringPickupDay).filter(d => routeDeliveryDays.includes(d))
    : []

  const handlePickupDayChange = (day: string) => {
    const valid = getValidDeliveryDays(day).filter(d => routeDeliveryDays.includes(d))
    setFormData(p => ({
      ...p,
      recurringPickupDay:   day,
      recurringDeliveryDay: valid.includes(p.recurringDeliveryDay) ? p.recurringDeliveryDay : "",
    }))
  }

  const canStep1 = isRecurring
    ? !!formData.recurringPickupDay && !!formData.recurringPickupTime
      && !!formData.recurringDeliveryDay && !!formData.recurringDeliveryTime
    : !!formData.pickupDate && !!formData.deliveryDate
      && !!formData.pickupTimeWindow && !!formData.deliveryTimeWindow

  function selectPaygo() {
    setServiceMode("paygo")
    setFormData(p => ({ ...p, frequency: "one_time" }))
  }

  function selectSubscribeType(t: "weekly" | "biweekly" | "monthly") {
    setServiceMode("subscription")
    setSubscribeType(t)
    if (t !== "monthly") setFormData(p => ({ ...p, frequency: t as "weekly" | "biweekly" }))
  }

  // Top-level "What's your preferred system?" choice for tenants who offer
  // both per-pound and per-bag pricing. Picking Per Pound/Per Bag resets to
  // a clean one-time state and expands the frequency choice (One-Time /
  // Weekly / Biweekly) directly beneath it; picking Monthly Subscription
  // jumps straight to the existing monthly-plan panel.
  function selectSystem(choice: "per_lb" | "per_bag" | "monthly") {
    setSystemChoice(choice)
    if (choice === "monthly") {
      selectSubscribeType("monthly")
    } else {
      setBothModeChoice(choice)
      selectPaygo()
    }
  }

  function selectFrequency(f: "one_time" | "weekly" | "biweekly") {
    if (f === "one_time") selectPaygo()
    else selectSubscribeType(f)
  }
  const onlyPayGo = !recurringEnabled && !monthlyPlanEnabled
  const currentFrequency: "one_time" | "weekly" | "biweekly" =
    serviceMode === "paygo" ? "one_time" : (subscribeType === "monthly" ? "one_time" : subscribeType)
  const ALL_FREQUENCY_OPTIONS = [
    { value: "one_time" as const, label: tw.tierOneTimeLabel, note: tw.tierNoCommitment || "Single pickup" },
    { value: "weekly"   as const, label: tw.tierWeekly,       note: tw.tierEveryWeek },
    { value: "biweekly" as const, label: tw.tierBiweekly,     note: tw.tierEveryTwoWeeks },
  ]
  const FREQUENCY_OPTIONS = recurringEnabled ? ALL_FREQUENCY_OPTIONS : ALL_FREQUENCY_OPTIONS.filter(o => o.value === "one_time")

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

  const addOnsSummary = [
    selectedDetergent && detergentOptions[0]?.id !== formData.detergentId ? selectedDetergent.name : null,
    ...selectedExtrasList.map(e => e.name),
  ].filter(Boolean).join(", ") || tw.standardNone

  const pickupSummary = isRecurring
    ? `${tw.pickupEvery} ${weekdayFull(locale, WEEKDAYS.find(d => d.id === formData.recurringPickupDay)?.num ?? 1)} · ${formData.recurringPickupTime}`
    : formData.pickupDate
      ? `${formatShortDate(formData.pickupDate, locale)} · ${formData.pickupTimeWindow}`
      : ""

  const deliverySummary = isRecurring
    ? `${tw.pickupEvery} ${weekdayFull(locale, WEEKDAYS.find(d => d.id === formData.recurringDeliveryDay)?.num ?? 1)} · ${formData.recurringDeliveryTime}`
    : formData.deliveryDate
      ? `${formatShortDate(formData.deliveryDate, locale)} · ${formData.deliveryTimeWindow}`
      : ""

  const checkoutMeta: Record<string, string> = {
    customerName:    formData.name,
    customerEmail:   formData.email,
    customerPhone:   formData.phone,
    address:         buildAddr(formData.pickupStreet, formData.pickupUnit, formData.pickupCity, formData.pickupState, formData.pickupZip),
    deliveryAddress: formData.sameAddress
      ? buildAddr(formData.pickupStreet, formData.pickupUnit, formData.pickupCity, formData.pickupState, formData.pickupZip)
      : buildAddr(formData.deliveryStreet, formData.deliveryUnit, formData.deliveryCity, formData.deliveryState, formData.deliveryZip),
    serviceType:     "wash_fold",
    subscriptionFrequency: formData.frequency,
    pricePerLbCents: String(pricePerLbCents),
    pounds:          String(isBagMode ? totalBagQty * LBS_PER_BAG : formData.pounds),
    numBags:         String(isBagMode ? Math.max(1, totalBagQty) : formData.numBags),
    bagSelection:    isBagMode
      ? JSON.stringify(bagConfig.bagSizes.filter(b => (bagQtys[b.id] ?? 0) > 0).map(b => ({ id: b.id, qty: bagQtys[b.id] })))
      : "",
    numComforters:   String(comforterTotalCount),
    comforterSizes:  comforterAddon && comforterTotalCount > 0
      ? comforterSizesList.filter(s => comforterQtys[s.id as CSize] > 0)
          .map(s => `${s.label}:${comforterQtys[s.id as CSize]}`).join(",")
      : "",
    flatRatePromo:   comforterPromo.toString(),
    detergent:       selectedDetergent?.name ?? "",
    extras:          selectedExtrasList.map(e => e.name).join(", "),
    extrasCents:     String(extrasCents),
    signature:       formData.signature,
    agreedToTerms:   formData.agreedToTerms.toString(),
    smsConsent:      formData.smsConsent.toString(),
    promoCode:           promo?.code ?? "",
    promoDiscountCents:  String(discountCents),
    giftCardCode:        giftCard?.code ?? "",
    giftCardDiscountCents: String(giftCardDiscountCents),
    deliveryFeeCents:    String(deliveryFeeCents),
    sameDay:             sameDay.toString(),
    sameDayFeeCents:     String(sameDayFeeCents),
    tipCents:            String(tipCents),
    specialInstructions: formData.specialInstructions,
    hangerItemsNote:     formData.hangerItemsNote,
  }
  if (!isRecurring && recurOptinEnabled && recurOpt !== "none") checkoutMeta.recurOptIn = recurOpt
  if (isRecurring) {
    checkoutMeta.recurringPickupDay      = formData.recurringPickupDay
    checkoutMeta.recurringPickupTime     = formData.recurringPickupTime
    checkoutMeta.recurringDeliveryDay    = formData.recurringDeliveryDay
    checkoutMeta.recurringDeliveryTime   = formData.recurringDeliveryTime
    checkoutMeta.pickupDate    = firstPickup?.toISOString()  ?? ""
    checkoutMeta.deliveryDate  = firstDelivery?.toISOString() ?? ""
    checkoutMeta.pickupTimeWindow   = formData.recurringPickupTime
    checkoutMeta.deliveryTimeWindow = formData.recurringDeliveryTime
  } else {
    checkoutMeta.pickupDate         = formData.pickupDate?.toISOString()  ?? ""
    checkoutMeta.deliveryDate       = formData.deliveryDate?.toISOString() ?? ""
    checkoutMeta.pickupTimeWindow   = formData.pickupTimeWindow
    checkoutMeta.deliveryTimeWindow = formData.deliveryTimeWindow
  }

  const CONTACT_FIELDS = [
    { label: tf.fullName, key: "name",  placeholder: "Jane Smith",       type: "text"  },
    { label: tf.email,    key: "email", placeholder: "jane@example.com", type: "email" },
    { label: tf.phone,    key: "phone", placeholder: "(407) 555-0100",   type: "tel"   },
  ]

  // ── payment step ───────────────────────────────────────────────────────────
  if (step === "payment") {
    return (
      <Card className="shadow-lg border-0 ring-1 ring-gray-100 overflow-hidden">
        <CardContent className="pt-6 space-y-5">
          <div className="rounded-2xl bg-[#fdf6f5] p-5 space-y-2.5">
            <h3 className="font-bold text-[var(--brand-primary)] text-sm uppercase tracking-wide mb-3">{tw.orderSummary}</h3>
            {[
              { label: tf.labelService,    value: tw.washFoldLabel },
              ...((recurringEnabled || formData.frequency !== "one_time") ? [{ label: tf.labelFrequency, value: formData.frequency === "one_time" ? tw.oneTimeLabel : formData.frequency === "weekly" ? tw.weeklyLabel : tw.biweeklyLabel }] : []),
              { label: tf.labelPickup,    value: pickupSummary },
              { label: tf.labelDelivery,  value: deliverySummary },
              { label: "Pickup Address",  value: buildAddr(formData.pickupStreet, formData.pickupUnit, formData.pickupCity, formData.pickupState, formData.pickupZip) },
              ...(!formData.sameAddress ? [{ label: "Delivery Address", value: buildAddr(formData.deliveryStreet, formData.deliveryUnit, formData.deliveryCity, formData.deliveryState, formData.deliveryZip) }] : []),
            ].map((row) => (
              <div key={row.label} className="flex justify-between gap-4 text-sm">
                <span className="text-gray-400 shrink-0">{row.label}</span>
                <span className="font-medium text-[var(--brand-primary)] text-right">{row.value}</span>
              </div>
            ))}
            {isRecurring && firstPickup && firstDelivery && (
              <div className="bg-blue-50 border border-blue-100 rounded-xl px-3 py-2.5 mt-1">
                <p className="text-xs font-bold text-blue-700 mb-1">{tw.subscriptionSchedule}</p>
                <p className="text-xs text-blue-600">{tw.firstPickupDate} <strong>{formatShortDate(firstPickup, locale)}</strong></p>
                <p className="text-xs text-blue-600">{tw.firstDeliveryDate} <strong>{formatShortDate(firstDelivery, locale)}</strong></p>
              </div>
            )}
            {promo && (
              <p className="text-xs font-semibold text-green-700">✓ {tf.promo} {promo.code} applied</p>
            )}
            <div className="text-xs text-gray-500 leading-relaxed border-t border-[var(--brand-primary)]/10 pt-2.5 space-y-1">
              {!isBagMode ? (<>
              <p>
                Estimated charge: <strong className="text-[var(--brand-primary)]">${totalDisplay}</strong> ({formData.numBags} {formData.numBags > 1 ? tf.bags : tf.bag} · {minLbs} lb minimum · {priceLabel}).
                You&apos;re only charged the corresponding amount based on the actual weight once it&apos;s picked up and weighed.
              </p>
              <p>
                Stripe will show a temporary hold of <strong className="text-[var(--brand-primary)]">${(preAuthCents / 100).toFixed(2)}</strong> below to confirm your card — that&apos;s just a safety buffer in case your order weighs more than expected, not the actual charge.
              </p>
              </>) : (
              <p>
                Total charge: <strong className="text-[var(--brand-primary)]">${totalDisplay}</strong> ({totalBagQty} {totalBagQty === 1 ? tf.bag : tf.bags}, flat rate).
                Nothing is charged today — Stripe will show a temporary hold below to confirm your card, then this exact amount is charged once your order is picked up.
              </p>
              )}
            </div>
          </div>
          <Checkout
            amountCents={preAuthCents}
            label={isBagMode ? `Wash & Fold — ${totalBagQty} bag${totalBagQty === 1 ? "" : "s"}` : `Wash & Fold — ~${formData.pounds} lbs`}
            manualCapture={true}
            onSuccess={() => {
              if (!isRecurring && emailCheckState !== "verified") setShowAccountPrompt(true)
              const chosenExtraIds = [...extraOptions, ...accessoryOptions].filter(e => formData.selectedExtras[e.id]).map(e => e.id)
              // Recurring customers get an explicit checkbox (default on) since these
              // preferences will apply to every future order — one-time customers
              // still get the convenience of it being remembered for next time.
              if (!isRecurring || formData.savePreferencesForFuture) {
                saveCustomerPreferences(formData.phone, formData.detergentId || null, chosenExtraIds)
              }
            }}
            metadata={checkoutMeta}
          />

          {/* Post-payment: invite one-time customer to create an account */}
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
    <Card className="shadow-lg border-0 ring-1 ring-gray-100">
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

        {/* ── STEP 1: Frequency + Schedule ── */}
        {step === 1 && (
          <div className="space-y-7">

            {/* ── Tier selector ── */}
            <div className="space-y-3">
              {!(onlyPayGo && !showsSystemPicker) && (
              <h3 className="text-xl font-extrabold text-[var(--brand-primary)]">
                {showsSystemPicker ? "What's your preferred system?" : tw.howToBook}
              </h3>
              )}
              {topSlot}

              <div className="space-y-2">
                {showsSystemPicker ? (<>
                  {/* ── Per Pound ── */}
                  <button type="button" onClick={() => selectSystem("per_lb")}
                    className={cn(
                      "w-full flex items-center justify-between rounded-2xl border-2 text-left transition-all duration-200",
                      systemChoice === "per_lb" ? "border-[var(--brand-accent)] bg-[#fdf6f3] p-4" : "border-gray-200 bg-white hover:border-gray-300 px-4 py-3"
                    )}>
                    <div className="flex-1 min-w-0">
                      <p className={cn("font-extrabold text-sm", systemChoice === "per_lb" ? "text-[var(--brand-primary)]" : "text-gray-500")}>
                        Per Pound
                      </p>
                      {systemChoice === "per_lb" && (
                        <p className="text-[11px] text-gray-400 mt-1.5 leading-snug">Pay by weight, no bag counting</p>
                      )}
                    </div>
                    <span className={cn("font-extrabold shrink-0 ml-4", systemChoice === "per_lb" ? "text-[var(--brand-accent)] text-lg" : "text-gray-400 text-sm")}>
                      {freqPricing.one_time.label}
                    </span>
                  </button>

                  {/* Frequency choice, expands directly under Per Pound once it's selected */}
                  {recurringEnabled && systemChoice === "per_lb" && (
                    <div className="grid grid-cols-3 gap-2 px-1 pb-1">
                      {FREQUENCY_OPTIONS.map(opt => (
                        <button key={opt.value} type="button" onClick={() => selectFrequency(opt.value)}
                          className={cn(
                            "flex flex-col items-center gap-0.5 rounded-xl border-2 py-2.5 px-2 transition-all",
                            currentFrequency === opt.value ? "border-[var(--brand-accent)] bg-[#fdf6f3]" : "border-gray-200 bg-white hover:border-gray-300"
                          )}>
                          <span className={cn("font-extrabold text-sm", currentFrequency === opt.value ? "text-[var(--brand-primary)]" : "text-gray-600")}>
                            {opt.label}
                          </span>
                          <span className="text-[10px] text-gray-400">{opt.note}</span>
                        </button>
                      ))}
                    </div>
                  )}

                  {/* ── Per Bag ── */}
                  <button type="button" onClick={() => selectSystem("per_bag")}
                    className={cn(
                      "w-full flex items-center justify-between rounded-2xl border-2 text-left transition-all duration-200",
                      systemChoice === "per_bag" ? "border-[var(--brand-accent)] bg-[#fdf6f3] p-4" : "border-gray-200 bg-white hover:border-gray-300 px-4 py-3"
                    )}>
                    <div className="flex-1 min-w-0">
                      <p className={cn("font-extrabold text-sm", systemChoice === "per_bag" ? "text-[var(--brand-primary)]" : "text-gray-500")}>
                        Per Bag
                      </p>
                      {systemChoice === "per_bag" && (
                        <p className="text-[11px] text-gray-400 mt-1.5 leading-snug">Flat price per bag size</p>
                      )}
                    </div>
                  </button>

                  {/* Frequency choice, expands directly under Per Bag once it's selected */}
                  {systemChoice === "per_bag" && (
                    <div className="grid grid-cols-3 gap-2 px-1 pb-1">
                      {FREQUENCY_OPTIONS.map(opt => (
                        <button key={opt.value} type="button" onClick={() => selectFrequency(opt.value)}
                          className={cn(
                            "flex flex-col items-center gap-0.5 rounded-xl border-2 py-2.5 px-2 transition-all",
                            currentFrequency === opt.value ? "border-[var(--brand-accent)] bg-[#fdf6f3]" : "border-gray-200 bg-white hover:border-gray-300"
                          )}>
                          <span className={cn("font-extrabold text-sm", currentFrequency === opt.value ? "text-[var(--brand-primary)]" : "text-gray-600")}>
                            {opt.label}
                          </span>
                          <span className="text-[10px] text-gray-400">{opt.note}</span>
                        </button>
                      ))}
                    </div>
                  )}

                  {/* ── Monthly Subscription ── */}
                  {monthlyPlanEnabled && (
                    <button type="button" onClick={() => selectSystem("monthly")}
                      className={cn(
                        "w-full flex items-center justify-between rounded-2xl border-2 text-left transition-all duration-200",
                        systemChoice === "monthly"
                          ? "border-[var(--brand-primary)] bg-[#f0f4f9] p-4"
                          : "border-gray-200 bg-white hover:border-gray-300 px-4 py-3"
                      )}>
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-1.5">
                          <p className={cn("font-extrabold text-sm", systemChoice === "monthly" ? "text-[var(--brand-primary)]" : "text-gray-500")}>
                            Monthly Subscription
                          </p>
                          <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-green-50 text-green-700 uppercase tracking-wide">
                            {tw.tierBestValue}
                          </span>
                        </div>
                        {systemChoice === "monthly" && (
                          <p className="text-[11px] text-gray-400 mt-1.5 leading-snug">{tw.tierFixedMonthlyFee}</p>
                        )}
                      </div>
                    </button>
                  )}
                </>) : onlyPayGo ? (
                  /* Recurring + monthly both OFF: only one way to book — no picker, no rate bar */
                  null
                ) : (<>
                  {/* ── Option 1: One-Time ── */}
                  <button type="button" onClick={selectPaygo}
                    className={cn(
                      "w-full flex items-center justify-between rounded-2xl border-2 text-left transition-all duration-200",
                      serviceMode === "paygo" ? "border-[var(--brand-accent)] bg-[#fdf6f3] p-4" : "border-gray-200 bg-white hover:border-gray-300 px-4 py-3"
                    )}>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2">
                        <span className={cn("inline-block text-[10px] font-bold px-2 py-0.5 rounded-full uppercase tracking-wide",
                          serviceMode === "paygo" ? "bg-[#fde8e5] text-[#b84c3e]" : "bg-gray-100 text-gray-500")}>
                          {tw.tierOneTimeLabel}
                        </span>
                        <p className={cn("font-extrabold text-sm", serviceMode === "paygo" ? "text-[var(--brand-primary)]" : "text-gray-500")}>
                          {tw.tierPayAsYouGo}
                        </p>
                      </div>
                      {serviceMode === "paygo" && tw.tierNoCommitment && (
                        <p className="text-[11px] text-gray-400 mt-1.5 leading-snug">
                          {tw.tierNoCommitment}
                        </p>
                      )}
                    </div>
                    {!isBagMode && (
                      <span className={cn("font-extrabold shrink-0 ml-4", serviceMode === "paygo" ? "text-[var(--brand-accent)] text-lg" : "text-gray-400 text-sm")}>
                        {freqPricing.one_time.label}
                      </span>
                    )}
                  </button>

                  {/* ── Option 2: Subscribe by weight (weekly / biweekly) ── */}
                  {recurringEnabled && <button type="button"
                    onClick={() => selectSubscribeType(subscribeType === "monthly" ? "weekly" : subscribeType)}
                    className={cn(
                      "w-full flex items-center justify-between rounded-2xl border-2 text-left transition-all duration-200",
                      serviceMode === "subscription" && subscribeType !== "monthly"
                        ? "border-[var(--brand-primary)] bg-[#f0f4f9] p-4"
                        : "border-gray-200 bg-white hover:border-gray-300 px-4 py-3"
                    )}>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2">
                        <span className={cn("inline-block text-[10px] font-bold px-2 py-0.5 rounded-full uppercase tracking-wide",
                          serviceMode === "subscription" && subscribeType !== "monthly"
                            ? "bg-[#d8e4f0] text-[var(--brand-primary)]"
                            : "bg-gray-100 text-gray-500")}>
                          {tw.tierRecurringLabel}
                        </span>
                        <p className={cn("font-extrabold text-sm", serviceMode === "subscription" && subscribeType !== "monthly" ? "text-[var(--brand-primary)]" : "text-gray-500")}>
                          {tw.tierSubscribeLabel}
                        </p>
                      </div>
                      {serviceMode === "subscription" && subscribeType !== "monthly" && (
                        <div className="mt-1.5 space-y-1">
                          <p className="text-[11px] text-gray-400 leading-snug">
                            {bagConfig.mode === "per_bag" ? tw.tierLockInBag : bagConfig.mode === "both" ? tw.tierLockInBoth : tw.tierLockIn}
                          </p>
                          <p className="text-[11px] text-amber-600 font-semibold leading-snug">
                            {subMinPickups > 0 ? tw.tierMinPickups.replace("{n}", String(subMinPickups)) : tw.tierNoMinPickups}
                          </p>
                        </div>
                      )}
                    </div>
                    {!isBagMode && (
                      <span className={cn("font-extrabold shrink-0 ml-4", serviceMode === "subscription" && subscribeType !== "monthly" ? "text-[var(--brand-accent)] text-lg" : "text-gray-400 text-sm")}>
                        {freqPricing.weekly.label}
                      </span>
                    )}
                  </button>}

                  {/* Weekly / Biweekly toggle — shown when subscribe-by-weight is active */}
                  {recurringEnabled && serviceMode === "subscription" && subscribeType !== "monthly" && (
                    <div className="grid grid-cols-2 gap-2 px-1 pb-1">
                      {([
                        { value: "weekly"   as const, label: tw.tierWeekly,    note: tw.tierEveryWeek },
                        { value: "biweekly" as const, label: tw.tierBiweekly,  note: tw.tierEveryTwoWeeks },
                      ] as const).map(opt => (
                        <button key={opt.value} type="button"
                          onClick={() => selectSubscribeType(opt.value)}
                          className={cn(
                            "flex flex-col items-center gap-0.5 rounded-xl border-2 py-2.5 px-2 transition-all",
                            subscribeType === opt.value ? "border-[var(--brand-accent)] bg-[#fdf6f3]" : "border-gray-200 bg-white hover:border-gray-300"
                          )}>
                          <span className={cn("font-extrabold text-sm", subscribeType === opt.value ? "text-[var(--brand-primary)]" : "text-gray-600")}>
                            {opt.label}
                          </span>
                          <span className="text-[10px] text-gray-400">{opt.note}</span>
                        </button>
                      ))}
                    </div>
                  )}

                  {/* ── Option 3: Monthly pre-paid plan ── */}
                  {monthlyPlanEnabled && (
                    <button type="button" onClick={() => selectSubscribeType("monthly")}
                      className={cn(
                        "w-full flex items-center justify-between rounded-2xl border-2 text-left transition-all duration-200",
                        serviceMode === "subscription" && subscribeType === "monthly"
                          ? "border-[var(--brand-primary)] bg-[#f0f4f9] p-4"
                          : "border-gray-200 bg-white hover:border-gray-300 px-4 py-3"
                      )}>
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span className={cn("text-[10px] font-bold px-2 py-0.5 rounded-full uppercase tracking-wide",
                            serviceMode === "subscription" && subscribeType === "monthly"
                              ? "bg-[#d8e4f0] text-[var(--brand-primary)]"
                              : "bg-gray-100 text-gray-500")}>
                            {tw.tierMonthlyLabel}
                          </span>
                          <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-green-50 text-green-700 uppercase tracking-wide">
                            {tw.tierBestValue}
                          </span>
                          <p className={cn("font-extrabold text-sm", serviceMode === "subscription" && subscribeType === "monthly" ? "text-[var(--brand-primary)]" : "text-gray-500")}>
                            {tw.tierPrePaidMonthly}
                          </p>
                        </div>
                        {serviceMode === "subscription" && subscribeType === "monthly" && (
                          <p className="text-[11px] text-gray-400 mt-1.5 leading-snug">
                            {tw.tierFixedMonthlyFee}
                          </p>
                        )}
                      </div>
                      <div className="shrink-0 ml-4 text-right">
                        <span className={cn("font-extrabold block", serviceMode === "subscription" && subscribeType === "monthly" ? "text-[var(--brand-accent)] text-base" : "text-gray-400 text-sm")}>
                          Fixed fee
                        </span>
                        {serviceMode === "subscription" && subscribeType === "monthly" && (
                          <span className="text-[10px] text-gray-400">Pre-paid</span>
                        )}
                      </div>
                    </button>
                  )}
                </>)}
              </div>
            </div>

            {/* ── Monthly plan panel (no booking form needed) ── */}
            {serviceMode === "subscription" && subscribeType === "monthly" && monthlyPlanEnabled && (
              <div className="rounded-2xl border border-gray-200 bg-gray-50 p-5 space-y-4">
                <p className="text-sm font-semibold text-[var(--brand-primary)]">{tw.tierMonthlyLabel}:</p>
                <div className="space-y-2">
                  {tw.tierMonthlyBullets.map((text: string) => (
                    <div key={text} className="flex items-start gap-2 text-sm text-gray-700">
                      <span className="text-green-600 font-bold mt-0.5 flex-shrink-0">✓</span>
                      <span>{text}</span>
                    </div>
                  ))}
                </div>
                <a href="/pricing"
                  className="flex items-center justify-center w-full h-12 rounded-xl bg-[var(--brand-primary)] text-white text-sm font-bold hover:bg-[#1a3a5c] transition-colors no-underline">
                  {tw.tierSeePlans}
                </a>
                <p className="text-xs text-center text-gray-400">{tw.tierCompleteNextPage}</p>
              </div>
            )}

            {/* ── Booking form: shown for paygo (one-time) OR subscribe weekly/biweekly ── */}
            {showTierAndBookingForm && (serviceMode === "paygo" || (serviceMode === "subscription" && subscribeType !== "monthly")) && (<>

            {/* Bag counter (per_lb tenants) OR bag-size picker (per_bag tenants) */}
            {!isBagMode ? (<>
            <div>
              <h3 className="text-xl font-extrabold text-[var(--brand-primary)] mb-1">{tw.howManyBags}</h3>
            </div>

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
              <p className="text-xs text-gray-400 leading-relaxed text-center pt-1">{tw.bagPhotoNote}</p>
            </div>
            </>) : (<>
            <div>
              <h3 className="text-xl font-extrabold text-[var(--brand-primary)] mb-1">{tw.howManyBags}</h3>
              <p className="text-sm text-gray-400">Pick a bag size and how many you have.</p>
            </div>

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

            {/* Per-lb: no estimate card — customer just picks bag count, then the date. */}
            {!isBagMode && freePickupDeliveryLineEnabled && (
              <p className="text-xs font-semibold text-green-600">{tw.freePickupDelivery}</p>
            )}
            {/* Estimate card (flat bag pricing only — the total is the real price) */}
            {isBagMode && (
            <div className="bg-[#fdf6f5] rounded-xl p-4 space-y-2">
              <div className="flex items-center justify-between">
                <div className="space-y-0.5">
                  <p className="text-xs text-[var(--brand-primary)]/50 font-medium uppercase tracking-wide">{isBagMode ? "Bags Selected" : tw.estimatedWeight}</p>
                  <p className="text-sm font-bold text-[var(--brand-primary)]">
                    {isBagMode
                      ? `${totalBagQty} ${totalBagQty === 1 ? tf.bag : tf.bags}`
                      : `(${formData.numBags} ${formData.numBags > 1 ? tf.bags : tf.bag} × ~${LBS_PER_BAG} lbs)`}
                  </p>
                </div>
                <div className="text-right">
                  <p className="text-xs text-[var(--brand-primary)]/50 font-medium uppercase tracking-wide">Estimated Price</p>
                  <p className="text-2xl font-extrabold text-[var(--brand-accent)]">${(baseCents / 100).toFixed(2)}</p>
                  {!isBagMode && <p className="text-[11px] text-gray-400 mt-0.5">at {priceLabel} · {minLbs} lb min</p>}
                </div>
              </div>
              {!isBagMode && (
                <div className="flex items-start gap-2 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
                  <svg className="w-3.5 h-3.5 text-amber-500 mt-0.5 shrink-0" fill="currentColor" viewBox="0 0 20 20">
                    <path fillRule="evenodd" d="M8.257 3.099c.765-1.36 2.722-1.36 3.486 0l5.58 9.92c.75 1.334-.213 2.98-1.742 2.98H4.42c-1.53 0-2.493-1.646-1.743-2.98l5.58-9.92zM11 13a1 1 0 11-2 0 1 1 0 012 0zm-1-8a1 1 0 00-1 1v3a1 1 0 002 0V6a1 1 0 00-1-1z" clipRule="evenodd" />
                  </svg>
                  <p className="text-xs text-amber-700 leading-relaxed">
                    <span className="font-bold">{tw.estimateNote}</span> {tw.chargedAt.replace("{priceLabel}", priceLabel).replace("18 lb", `${minLbs} lb`)}
                  </p>
                </div>
              )}
              {isBagMode && (
                <div className="flex items-start gap-2 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
                  <svg className="w-3.5 h-3.5 text-amber-500 mt-0.5 shrink-0" fill="currentColor" viewBox="0 0 20 20">
                    <path fillRule="evenodd" d="M8.257 3.099c.765-1.36 2.722-1.36 3.486 0l5.58 9.92c.75 1.334-.213 2.98-1.742 2.98H4.42c-1.53 0-2.493-1.646-1.743-2.98l5.58-9.92zM11 13a1 1 0 11-2 0 1 1 0 012 0zm-1-8a1 1 0 00-1 1v3a1 1 0 002 0V6a1 1 0 00-1-1z" clipRule="evenodd" />
                  </svg>
                  <p className="text-xs text-amber-700 leading-relaxed">
                    <span className="font-bold">Flat rate by the bag.</span> This is your final price for the bags selected above — nothing changes based on weight.
                  </p>
                </div>
              )}
              {freePickupDeliveryLineEnabled && (
                <p className="text-xs font-semibold text-green-600 pt-1">{tw.freePickupDelivery}</p>
              )}
            </div>
            )}

            {/* ── DATE / SCHEDULE SECTION ── */}
            <div className="border-t border-gray-100 pt-6">

              {/* RECURRING: weekday + time picker */}
              {isRecurring ? (
                <div className="space-y-6">
                  <div>
                    <h4 className="font-extrabold text-[var(--brand-primary)] text-base mb-1">{tw.recurringTitle}</h4>
                    <p className="text-sm text-gray-400">
                      {formData.frequency === "weekly" ? tw.recurringWeekly : tw.recurringBiweekly}
                      {" "}{tw.recurringCardCharge}
                    </p>
                  </div>

                  {/* ── Pickup section ── */}
                  <div className="rounded-2xl overflow-hidden border border-[#f0d4d0] shadow-sm">
                    <div className="bg-[var(--brand-accent)] px-4 py-2.5 flex items-center gap-2">
                      <span className="text-white text-base">🚗</span>
                      <span className="text-white font-extrabold text-sm tracking-wide">Pickup</span>
                    </div>
                    <div className="bg-[#fff8f7] p-4 space-y-4">
                      <WeekdayPicker
                        accent="coral"
                        label={tw.pickupDay}
                        value={formData.recurringPickupDay}
                        available={availablePickupDays}
                        onChange={handlePickupDayChange}
                        locale={locale}
                      />
                      {formData.recurringPickupDay && (
                        <div>
                          <p className="text-[11px] font-bold text-gray-400 uppercase tracking-widest mb-3">{tw.pickupTime}</p>
                          <div className="flex gap-2 flex-wrap">
                            {getAllTimeWindows(activeRoutes).map(w => (
                              <button key={w.id} type="button"
                                onClick={() => setFormData(p => ({ ...p, recurringPickupTime: w.label }))}
                                className={cn("px-4 py-2.5 rounded-xl text-sm font-bold border-2 transition-all",
                                  formData.recurringPickupTime === w.label
                                    ? "bg-[var(--brand-accent)] border-[var(--brand-accent)] text-white shadow-md"
                                    : "bg-white border-gray-200 text-[var(--brand-primary)] hover:border-gray-400")}>
                                {w.label}
                              </button>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  </div>

                  {/* ── Arrow connector ── */}
                  {formData.recurringPickupDay && formData.recurringPickupTime && (
                    <div className="flex items-center justify-center -my-2">
                      <div className="flex flex-col items-center gap-0.5">
                        <div className="w-px h-3 bg-gray-200" />
                        <div className="bg-white border border-gray-200 rounded-full p-1.5 shadow-sm">
                          <svg className="w-4 h-4 text-[var(--brand-primary)]" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                            <path strokeLinecap="round" strokeLinejoin="round" d="M19 14l-7 7m0 0l-7-7m7 7V3" />
                          </svg>
                        </div>
                        <div className="w-px h-3 bg-gray-200" />
                      </div>
                    </div>
                  )}

                  {/* ── Delivery section ── */}
                  {formData.recurringPickupDay && formData.recurringPickupTime && (
                    <div className="rounded-2xl overflow-hidden border border-[#c8d4e8] shadow-sm">
                      <div className="bg-[var(--brand-primary)] px-4 py-2.5 flex items-center gap-2">
                        <span className="text-white text-base">📦</span>
                        <span className="text-white font-extrabold text-sm tracking-wide">Delivery</span>
                      </div>
                      <div className="bg-[#f5f8ff] p-4 space-y-4">
                        <WeekdayPicker
                          accent="navy"
                          label={tw.deliveryDay}
                          value={formData.recurringDeliveryDay}
                          available={validDeliveryDays}
                          onChange={(d) => setFormData(p => ({ ...p, recurringDeliveryDay: d }))}
                          locale={locale}
                        />
                        {formData.recurringDeliveryDay && (
                          <div>
                            <p className="text-[11px] font-bold text-gray-400 uppercase tracking-widest mb-3">{tw.deliveryTime}</p>
                            <div className="flex gap-2 flex-wrap">
                              {getAllTimeWindows(activeRoutes).map(w => (
                                <button key={w.id} type="button"
                                  onClick={() => setFormData(p => ({ ...p, recurringDeliveryTime: w.label }))}
                                  className={cn("px-4 py-2.5 rounded-xl text-sm font-bold border-2 transition-all",
                                    formData.recurringDeliveryTime === w.label
                                      ? "bg-[var(--brand-primary)] border-[var(--brand-primary)] text-white shadow-md"
                                      : "bg-white border-gray-200 text-[var(--brand-primary)] hover:border-gray-400")}>
                                  {w.label}
                                </button>
                              ))}
                            </div>
                          </div>
                        )}
                      </div>
                    </div>
                  )}

                  {/* First pickup / delivery preview */}
                  {firstPickup && firstDelivery && (
                    <div className="bg-[var(--brand-primary)] rounded-2xl px-5 py-4">
                      <p className="text-[10px] font-bold text-white/50 uppercase tracking-widest mb-3">{tw.yourFirstOrder}</p>
                      <div className="flex items-center gap-3">
                        <div className="flex-1 bg-white/10 rounded-xl px-4 py-3">
                          <p className="text-[var(--brand-accent)] text-[10px] font-bold uppercase tracking-wide mb-0.5">🚗 {tw.pickupLabel}</p>
                          <p className="font-extrabold text-white text-base">{formatShortDate(firstPickup, locale)}</p>
                        </div>
                        <svg className="w-5 h-5 text-white/30 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                          <path strokeLinecap="round" strokeLinejoin="round" d="M13 7l5 5m0 0l-5 5m5-5H6" />
                        </svg>
                        <div className="flex-1 bg-white/10 rounded-xl px-4 py-3">
                          <p className="text-blue-300 text-[10px] font-bold uppercase tracking-wide mb-0.5">📦 {tw.deliveryLabel}</p>
                          <p className="font-extrabold text-white text-base">{formatShortDate(firstDelivery, locale)}</p>
                        </div>
                      </div>
                      <p className="text-[10px] text-white/40 mt-3 text-center">
                        {formData.frequency === "weekly" ? tw.repeatsEveryWeek : tw.repeatsEveryTwoWeeks}
                      </p>
                    </div>
                  )}
                </div>

              ) : (
                /* ONE-TIME: date strip (Mon–Fri) */
                <div className="space-y-6">
                  <div>
                    <div className="flex items-center gap-1.5 mb-3">
                      <span className="w-5 h-5 rounded-full bg-[var(--brand-accent)] text-white text-[10px] font-bold flex items-center justify-center">1</span>
                      <h4 className="font-bold text-[var(--brand-primary)] text-sm">{tf.labelPickup} {tf.dateTimeLabel}</h4>
                      {timezone && (
                        <span className="text-[9px] font-bold text-gray-400 bg-[#f7f8fb] border border-gray-200 rounded-full px-2 py-0.5 uppercase tracking-wide">
                          {getTimezoneLabel(timezone)}
                        </span>
                      )}
                    </div>
                    {sameDayAvailableToday && (
                      <button
                        type="button"
                        onClick={selectSameDay}
                        className={`mb-4 flex items-center justify-between w-full rounded-xl border-2 px-4 py-3 text-left transition-colors ${
                          sameDay ? "border-[var(--brand-accent)] bg-[var(--brand-accent)]/10" : "border-amber-200 bg-amber-50 hover:bg-amber-100"
                        }`}
                      >
                        <span className="text-sm font-bold text-[#0D2240]">⚡ Same-day delivery available today</span>
                        <span className="text-sm font-bold text-[var(--brand-accent)]">+${(sameDayConfig.feeCents / 100).toFixed(2)}</span>
                      </button>
                    )}
                    <DateStrip selected={formData.pickupDate} onSelect={handlePickupSelect} isAvailable={isPickupAvailable} tomorrow={tf.tomorrow} locale={locale} />
                    {formData.pickupDate && (
                      <TimeSlotPicker label={tf.availableTimeSlots} value={formData.pickupTimeWindow} onChange={(v) => setFormData(p => ({ ...p, pickupTimeWindow: v }))} windows={getTimeWindowsForDate(formData.pickupDate!, activeRoutes, "pickup")} />
                    )}
                  </div>
                  {formData.pickupDate && formData.pickupTimeWindow && (
                    <div>
                      <div className="flex items-center gap-1.5 mb-3">
                        <span className="w-5 h-5 rounded-full bg-[var(--brand-accent)] text-white text-[10px] font-bold flex items-center justify-center">2</span>
                        <h4 className="font-bold text-[var(--brand-primary)] text-sm">{tf.labelDelivery} {tf.dateTimeLabel}</h4>
                      </div>
                      {formData.deliveryDate && (
                        <p className="text-xs text-[var(--brand-accent)] font-medium mb-3">
                          {tw.suggested} {formatShortDate(formData.deliveryDate, locale)}
                        </p>
                      )}
                      <DateStrip selected={formData.deliveryDate} onSelect={(d) => setFormData(p => ({ ...p, deliveryDate: d }))} isAvailable={isDeliveryAvailable} tomorrow={tf.tomorrow} locale={locale} />
                      {formData.deliveryDate && <TimeSlotPicker label={tf.availableTimeSlots} value={formData.deliveryTimeWindow} onChange={(v) => setFormData(p => ({ ...p, deliveryTimeWindow: v }))} windows={getTimeWindowsForDate(formData.deliveryDate!, activeRoutes, "delivery")} />}
                    </div>
                  )}
                </div>
              )}
            </div>

            <Button className="w-full h-12 text-base font-bold bg-[var(--brand-primary)] hover:bg-[#1a3a5c] mt-2"
              disabled={!canStep1} onClick={() => setStep(2)}>
              {tf.continueAddOns}
            </Button>
            </>)}
          </div>
        )}

        {/* ── STEP 2: Add-Ons ── */}
        {step === 2 && (
          <div className="space-y-6">
            <div>
              <h3 className="text-xl font-extrabold text-[var(--brand-primary)] mb-1">{tr.bookingForm.customizeWash}</h3>
              <p className="text-sm text-gray-400">{tr.bookingForm.addOnsOptional}</p>
            </div>

            {detergentOptions.length > 0 && (
              <div>
                <h4 className="font-bold text-[var(--brand-primary)] text-sm mb-3">{tf.detergentPreference}</h4>
                <div className="space-y-2">
                  {detergentOptions.map((opt, i) => (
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
                        {opt.description && <p className="text-xs text-gray-400">{optDesc(opt)}</p>}
                      </div>
                      {opt.price_cents === 0
                        ? <span className="text-[10px] font-bold text-green-600 bg-green-50 px-2 py-0.5 rounded-full">{tf.freeBadge}</span>
                        : <span className="text-[10px] font-bold text-[var(--brand-primary)] bg-gray-100 px-2 py-0.5 rounded-full">+${(opt.price_cents / 100).toFixed(2)}{unitSuffix(opt.pricing_unit, locale)}</span>
                      }
                    </label>
                  ))}
                </div>
              </div>
            )}

            {visibleExtraOptions.length > 0 && (
              <div>
                <h4 className="font-bold text-[var(--brand-primary)] text-sm mb-3">{tf.treatmentAddOns}</h4>
                <div className="space-y-2">
                  {visibleExtraOptions.map((addon) => (
                    <label key={addon.id}
                      className={cn("flex items-center gap-3 p-4 rounded-2xl border-2 cursor-pointer transition-all",
                        formData.selectedExtras[addon.id] ? "border-[var(--brand-accent)] bg-[#fdf6f3]" : "border-gray-100 bg-white hover:border-gray-200")}>
                      <Checkbox
                        checked={!!formData.selectedExtras[addon.id]}
                        onCheckedChange={(c) => setFormData(p => ({ ...p, selectedExtras: { ...p.selectedExtras, [addon.id]: c as boolean } }))}
                        className="shrink-0" />
                      <div className="flex-1">
                        <p className="font-semibold text-[var(--brand-primary)] text-sm">{optName(addon)}</p>
                        {addon.description && <p className="text-xs text-gray-400">{optDesc(addon)}</p>}
                      </div>
                      {addon.price_cents === 0
                        ? <span className="text-[10px] font-bold text-green-600 bg-green-50 px-2 py-0.5 rounded-full">{tf.freeBadge}</span>
                        : <span className="text-[10px] font-bold text-[var(--brand-primary)] bg-gray-100 px-2 py-0.5 rounded-full">+${(addon.price_cents / 100).toFixed(2)}{unitSuffix(addon.pricing_unit, locale)}</span>
                      }
                    </label>
                  ))}
                </div>
              </div>
            )}

            {accessoryOptions.length > 0 && (
              <div>
                <h4 className="font-bold text-[var(--brand-primary)] text-sm mb-3">{tf.accessoryAddOns}</h4>
                <div className="space-y-2">
                  {accessoryOptions
                    .filter(addon => !addon.requires_comforter || comforterAddon)
                    .map((addon) => {
                      const saleOn = isSaleActive(addon)
                      const price = effectivePrice(addon)
                      // Matched by name rather than a fixed id — this row is admin-configured
                      // data (Admin -> Pricing -> Hangers / service_options), not a hardcoded
                      // option, so there's no stable id to key off of.
                      const isHangers = optName(addon).toLowerCase().includes("hanger")
                      return (
                        <div key={addon.id}>
                          <label
                            className={cn("flex items-center gap-3 p-4 rounded-2xl border-2 cursor-pointer transition-all",
                              formData.selectedExtras[addon.id] ? "border-[var(--brand-accent)] bg-[#fdf6f3]" : "border-gray-100 bg-white hover:border-gray-200")}>
                            <Checkbox
                              checked={!!formData.selectedExtras[addon.id]}
                              onCheckedChange={(c) => setFormData(p => ({ ...p, selectedExtras: { ...p.selectedExtras, [addon.id]: c as boolean } }))}
                              className="shrink-0" />
                            <div className="flex-1">
                              <p className="font-semibold text-[var(--brand-primary)] text-sm">{optName(addon)}</p>
                              {addon.description && <p className="text-xs text-gray-400">{optDesc(addon)}</p>}
                            </div>
                            {price === 0 ? (
                              <span className="text-[10px] font-bold text-green-600 bg-green-50 px-2 py-0.5 rounded-full">{tf.freeBadge}</span>
                            ) : saleOn ? (
                              <div className="flex flex-col items-end gap-0.5">
                                <span className="text-[10px] font-bold text-[var(--brand-accent)] bg-[#fdf6f3] px-2 py-0.5 rounded-full">+${(price / 100).toFixed(2)}{unitSuffix(addon.pricing_unit, locale)}</span>
                                <span className="text-[10px] text-gray-400 line-through">+${(addon.price_cents / 100).toFixed(2)}{unitSuffix(addon.pricing_unit, locale)}</span>
                              </div>
                            ) : (
                              <span className="text-[10px] font-bold text-[var(--brand-primary)] bg-gray-100 px-2 py-0.5 rounded-full">+${(price / 100).toFixed(2)}{unitSuffix(addon.pricing_unit, locale)}</span>
                            )}
                          </label>
                          {isHangers && formData.selectedExtras[addon.id] && (
                            <div className="mt-2 ml-1">
                              <textarea
                                value={formData.hangerItemsNote}
                                onChange={e => setFormData(p => ({ ...p, hangerItemsNote: e.target.value.slice(0, 300) }))}
                                placeholder={locale === "es" ? "ej. camisas de vestir, blusas, pantalones de vestir" : "e.g. dress shirts, blouses, slacks"}
                                rows={2}
                                className="w-full rounded-xl border-2 border-gray-200 px-3 py-2 text-sm text-[var(--brand-primary)] focus:outline-none focus:border-[var(--brand-accent)] resize-none" />
                              <p className="text-[11px] text-gray-300 mt-1 text-right">{formData.hangerItemsNote.length}/300</p>
                            </div>
                          )}
                        </div>
                      )
                    })}
                </div>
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
                        {tf.promoActive.replace("${price}", `$${(comforterPromoCents / 100).toFixed(0)}`)}
                      </p>
                    </div>
                  )}
                  {comforterSizesList.map(s => {
                    const qty   = comforterQtys[s.id as CSize]
                    const price = comforterPromo ? comforterPromoCents : s.cents
                    return (
                      <div key={s.id} className="flex items-center justify-between p-3 rounded-xl bg-[#f7f8fb] border border-gray-100">
                        <div>
                          <p className="font-semibold text-[var(--brand-primary)] text-sm">{(tf.comforterSizes as Record<string, {label:string;note:string}>)[s.id]?.label ?? s.label}</p>
                          <p className="text-xs text-gray-400">
                            {(tf.comforterSizes as Record<string, {label:string;note:string}>)[s.id]?.note ?? s.note} · <span className={comforterPromo ? "text-[var(--brand-accent)] font-bold" : ""}>${(price / 100).toFixed(2)} {tf.eaLabel}</span>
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
                  <p className="text-xs text-center text-amber-600 font-semibold pt-1">
                    {tf.comforterWashableNote}
                  </p>
                  <p className="text-xs text-center text-gray-400 italic pt-0.5">
                    {tf.comforterCareLabel}
                  </p>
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

            {isRecurring && (
              <label className="flex items-start gap-3 p-4 rounded-2xl border-2 border-gray-100 bg-[#f7f8fb] cursor-pointer">
                <Checkbox
                  checked={formData.savePreferencesForFuture}
                  onCheckedChange={c => setFormData(p => ({ ...p, savePreferencesForFuture: c as boolean }))}
                  className="mt-0.5 shrink-0" />
                <span className="text-sm text-[var(--brand-primary)]">
                  <span className="font-semibold">{tf.savePreferencesLabel}</span>
                  <span className="block text-xs text-gray-400 mt-0.5">{tf.savePreferencesSub}</span>
                </span>
              </label>
            )}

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
              {CONTACT_FIELDS.map(({ label, key, placeholder, type }) => (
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
              serviceType="wash_fold"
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
                { label: tf.labelService,    value: tw.washFoldLabel },
                { label: tf.labelFrequency,  value: formData.frequency === "one_time" ? tw.oneTimeLabel : formData.frequency === "weekly" ? tw.weeklyLabel : tw.biweeklyLabel },
                ...(isBagMode
                  ? [{ label: tf.labelBags, value: bagConfig.bagSizes.filter(b => (bagQtys[b.id] ?? 0) > 0).map(b => `${bagQtys[b.id]}x ${b.label}`).join(", ") }]
                  : [
                      { label: tf.labelRate,      value: priceLabel },
                      { label: tf.labelEstWeight, value: `~${formData.pounds} lbs` },
                      { label: tf.labelBags,      value: `${formData.numBags} ${formData.numBags > 1 ? tf.bags : tf.bag}` },
                    ]),
                { label: tw.detergentLabel,  value: selectedDetergent?.name ?? "" },
                { label: tf.labelAddOns,     value: addOnsSummary === tw.standardNone ? tw.none : addOnsSummary },
                ...(comforterTotalCount > 0 ? [{
                  label: "🛏️ Comforters",
                  value: comforterSizesList.filter(s => comforterQtys[s.id as CSize] > 0)
                    .map(s => `${s.label} ×${comforterQtys[s.id as CSize]}`).join(", ")
                    + ` · +$${(comforterSubtotalCents/100).toFixed(2)}`
                }] : []),
                { label: tf.labelPickup,     value: pickupSummary },
                { label: tf.labelDelivery,   value: deliverySummary },
                { label: "Pickup Address",   value: buildAddr(formData.pickupStreet, formData.pickupUnit, formData.pickupCity, formData.pickupState, formData.pickupZip) },
                ...(!formData.sameAddress ? [{ label: "Delivery Address", value: buildAddr(formData.deliveryStreet, formData.deliveryUnit, formData.deliveryCity, formData.deliveryState, formData.deliveryZip) }] : []),
              ].map((row) => (
                <div key={row.label} className="flex justify-between gap-4">
                  <span className="text-gray-400 shrink-0">{row.label}</span>
                  <span className="font-medium text-[var(--brand-primary)] text-right">{row.value}</span>
                </div>
              ))}
              {isRecurring && firstPickup && firstDelivery && (
                <div className="bg-blue-50 rounded-xl px-3 py-2 mt-1">
                  <p className="text-xs text-blue-600">
                    {tw.firstPickupDate} <strong>{formatShortDate(firstPickup, locale)}</strong> →
                    {tw.firstDeliveryDate} <strong>{formatShortDate(firstDelivery, locale)}</strong>
                  </p>
                </div>
              )}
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
              {zoneMatch && zonePricing && (
                <div className="flex justify-between gap-4 text-green-700">
                  <span className="shrink-0">📍 {zonePricing.label || "Local rate"}: ${(pricePerLbCents / 100).toFixed(2)}/lb{zonePricing.freeDelivery ? " · free pickup & delivery" : ""}</span>
                </div>
              )}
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
                <span className="text-[var(--brand-primary)]">{tf.estimatedTotal}</span>
                <span className="text-[var(--brand-accent)]">${totalDisplay}</span>
              </div>
              <p className="text-[10px] text-gray-400">{tw.finalChargeNote}</p>
            </div>

            {!isRecurring && recurOptinEnabled && (
              <div className="rounded-2xl border-2 border-gray-100 bg-[#f7f8fb] p-4 space-y-3">
                <label className="flex items-start gap-3 cursor-pointer">
                  <Checkbox
                    checked={recurOpt !== "none"}
                    onCheckedChange={c => setRecurOpt(c ? "weekly" : "none")}
                    className="mt-0.5 shrink-0" />
                  <span className="text-sm text-[var(--brand-primary)]">
                    <span className="font-semibold">Want to make this a recurring service?</span>
                    <span className="block text-xs text-gray-400 mt-0.5">We&apos;ll repeat this same pickup day and time. Cancel anytime from your account.</span>
                  </span>
                </label>
                {recurOpt !== "none" && (
                  <div className="grid grid-cols-2 gap-2 pl-8">
                    {([{ v: "weekly" as const, l: "Every week" }, { v: "biweekly" as const, l: "Every 2 weeks" }]).map(o => (
                      <button key={o.v} type="button" onClick={() => setRecurOpt(o.v)}
                        className={cn("rounded-xl border-2 py-2 text-sm font-extrabold transition-all",
                          recurOpt === o.v ? "border-[var(--brand-accent)] bg-[#fdf6f3] text-[var(--brand-primary)]" : "border-gray-200 bg-white text-gray-600 hover:border-gray-300")}>
                        {o.l}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}

            {isRecurring && (
              <div className="bg-blue-50 border border-blue-100 rounded-2xl px-4 py-3">
                <p className="text-xs font-bold text-blue-700 mb-1">{tw.subscriptionCommitment}</p>
                <p className="text-xs text-blue-600 leading-relaxed">
                  {tw.subscriptionCommitText} {formData.frequency === "weekly" ? tw.weeklyLabel : tw.biweeklyLabel} {priceLabel}.
                  {" "}{tw.subscriptionCommitText2}
                </p>
              </div>
            )}

            {/* ── Required agreements + signature ── */}
            <div className="rounded-2xl border-2 border-[var(--brand-accent)]/25 bg-[#fdf6f5]/60 p-4 space-y-3">
              {/* Terms */}
              <label className={`flex items-start gap-3 cursor-pointer rounded-xl border-2 p-3 transition-all ${formData.agreedToTerms ? "border-green-300 bg-green-50" : "border-dashed border-gray-300 bg-white hover:border-[var(--brand-accent)]/50"}`}>
                <Checkbox checked={formData.agreedToTerms}
                  onCheckedChange={(c) => setFormData(p => ({ ...p, agreedToTerms: c as boolean }))}
                  className="mt-0.5 shrink-0" />
                <span className="text-sm text-gray-700 leading-relaxed">
                  {isRecurring ? tw.agreeWeightSubTerms : tw.agreeWeightTerms}
                  {!formData.agreedToTerms && <span className="ml-1.5 text-[var(--brand-accent)] font-bold text-[11px]">← required</span>}
                </span>
              </label>

              {/* SMS consent */}
              <label className={`flex items-start gap-3 cursor-pointer rounded-xl border-2 p-3 transition-all ${formData.smsConsent ? "border-green-300 bg-green-50" : "border-dashed border-gray-300 bg-white hover:border-[var(--brand-accent)]/50"}`}>
                <Checkbox checked={formData.smsConsent}
                  onCheckedChange={(c) => setFormData(p => ({ ...p, smsConsent: c as boolean }))}
                  className="mt-0.5 shrink-0" />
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
