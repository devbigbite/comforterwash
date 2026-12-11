"use client"

import { useState, useEffect } from "react"
import PhotoUploader from "./photo-uploader"

interface Bag { id: string; bag_number: number; label_code: string; status: string }

const COLORS = [
  { key: "red",     label: "Red",      hex: "#ef4444" },
  { key: "blue",    label: "Blue",     hex: "#3b82f6" },
  { key: "sky",     label: "Sky Blue", hex: "#38bdf8" },
  { key: "green",   label: "Green",    hex: "#22c55e" },
  { key: "lime",    label: "Lime",     hex: "#84cc16" },
  { key: "pink",    label: "Pink",     hex: "#f472b6" },
  { key: "hotpink", label: "Hot Pink", hex: "#ec4899" },
  { key: "orange",  label: "Orange",   hex: "#f97316" },
  { key: "yellow",  label: "Yellow",   hex: "#eab308" },
  { key: "purple",  label: "Purple",   hex: "#a855f7" },
]

// Grid of color swatches — used both for the initial "no color assigned"
// error state and the "out of stock, pick another" override. Colors already
// used by another order today (takenColors) are shown disabled so a driver
// can't accidentally create a same-day collision, except the order's own
// currently-selected color, which always stays selectable.
function ColorPicker({
  selectedColor, takenColors, onSelect,
}: {
  selectedColor: string
  takenColors: string[]
  onSelect: (colorKey: string) => void
}) {
  return (
    <div className="grid grid-cols-5 gap-2">
      {COLORS.map(c => {
        const isTaken = takenColors.includes(c.key) && c.key !== selectedColor
        const isSelected = c.key === selectedColor
        return (
          <button
            key={c.key}
            type="button"
            disabled={isTaken}
            onClick={() => onSelect(c.key)}
            title={isTaken ? `${c.label} — already used by another order today` : c.label}
            className={`aspect-square rounded-xl flex items-center justify-center transition-all ${
              isSelected ? "ring-4 ring-[#0D2240] ring-offset-1" : "ring-1 ring-black/5"
            } ${isTaken ? "opacity-25 cursor-not-allowed" : "hover:scale-105"}`}
            style={{ background: c.hex }}
          >
            {isSelected && <span className="text-white text-lg font-black drop-shadow">✓</span>}
          </button>
        )
      })}
    </div>
  )
}

interface Props {
  bookingId: string
  bags: Bag[]
  estimatedLbs: number
  takenColors?: string[]
  existingColorKey?: string | null
  dropoffLocation?: "warehouse" | "facility"
  allPending: boolean
  allPickedUp: boolean
  somePickedUp: boolean
  allAtWarehouse: boolean
  allAtFacility: boolean
  allReady: boolean
  allReadyAtWarehouse: boolean
  allOutForDel: boolean
  allDone: boolean
  pickupDate: string | null
  deliveryDate: string | null
  assignedFacilityName: string | null
  facilityAddress: string | null
  enrouteAlreadySent: boolean
  // Whether each photo checkpoint already has a photo on file server-side —
  // see the comment at the query site in page.tsx for why this matters.
  hasCustomerPickupPhoto?: boolean
  existingCustomerPickupPhotoUrl?: string | null
  hasWarehouseDropoffPhoto?: boolean
  existingFloorPhotoUrl?: string | null
  hasDeliveryPhoto?: boolean
  existingDeliveryPhotoUrl?: string | null
  // server actions
  notifyPickupEnroute: (fd: FormData) => Promise<void>
  confirmPickup:    (fd: FormData) => Promise<void>
  confirmDropoff:   (fd: FormData) => Promise<void>
  confirmDelivery:  (fd: FormData) => Promise<void>
  recordPhotoEvent: (fd: FormData) => Promise<void>
}

const SESSION_KEY = "washfold_driver_worker"

function PhotoRequired({ taken, error }: { taken: boolean; error: boolean }) {
  if (taken) return <p className="text-green-600 text-sm font-semibold px-1 pt-1">✓ Photo taken</p>
  if (error) return <p className="text-red-500 text-sm font-semibold px-1 pt-1">⚠ Photo required before continuing</p>
  return null
}

export default function DriverOrderClient({
  bookingId, bags, estimatedLbs,
  takenColors = [], existingColorKey,
  dropoffLocation = "facility",
  allPending, allPickedUp, somePickedUp,
  allAtWarehouse, allAtFacility,
  allReady, allReadyAtWarehouse,
  allOutForDel, allDone,
  pickupDate, deliveryDate, assignedFacilityName, facilityAddress,
  enrouteAlreadySent,
  hasCustomerPickupPhoto: initialHasCustomerPickupPhoto = false,
  existingCustomerPickupPhotoUrl = null,
  hasWarehouseDropoffPhoto: initialHasWarehouseDropoffPhoto = false,
  existingFloorPhotoUrl = null,
  hasDeliveryPhoto: initialHasDeliveryPhoto = false,
  existingDeliveryPhotoUrl = null,
  notifyPickupEnroute, confirmPickup, confirmDropoff, confirmDelivery, recordPhotoEvent,
}: Props) {
  const today         = new Date().toISOString().split("T")[0]
  const isPickupDay   = pickupDate  === today
  const isDeliveryDay = deliveryDate === today

  const [driverName, setDriverName]         = useState("")
  const [submitting, setSubmitting]         = useState<string | null>(null)
  const [actualBagCount, setActualBagCount] = useState(bags.length)
  const [selectedColor, setSelectedColor]   = useState<string>(existingColorKey ?? "")
  const [colorError, setColorError]         = useState(false)
  const [showColorPicker, setShowColorPicker] = useState(false)

  // Per-bag weights for dropoff
  const [bagWeights, setBagWeights]   = useState<string[]>(() => bags.map(() => ""))
  const totalWeight     = bagWeights.reduce((sum, w) => sum + (parseFloat(w) || 0), 0)
  const allSlotsWeighed = bagWeights.length > 0 && bagWeights.every(w => parseFloat(w) > 0)

  // Photo checkpoints
  const [weightError, setWeightError] = useState(false)

  const [hasCustomerPickupPhoto,   setHasCustomerPickupPhoto]   = useState(initialHasCustomerPickupPhoto)
  const [customerPickupPhotoErr,   setCustomerPickupPhotoErr]   = useState(false)
  const [hasWarehouseDropoffPhoto, setHasWarehouseDropoffPhoto] = useState(initialHasWarehouseDropoffPhoto)
  const [warehouseDropoffPhotoErr, setWarehouseDropoffPhotoErr] = useState(false)
  const [floorPhotoUrl,            setFloorPhotoUrl]            = useState<string | null>(existingFloorPhotoUrl)
  // Photo at pickup-from-warehouse/facility (Step 1) was dropped per explicit
  // request — only the delivery-to-customer photo (Step 2) is still required.
  const [hasDeliveryPhoto,         setHasDeliveryPhoto]         = useState(initialHasDeliveryPhoto)
  const [deliveryPhotoErr,         setDeliveryPhotoErr]         = useState(false)

  // Auto-init: color from available pool, name from clock-in session
  useEffect(() => {
    try {
      const raw = localStorage.getItem(SESSION_KEY)
      if (raw) {
        const s = JSON.parse(raw)
        if (s?.workerName) setDriverName(s.workerName)
      }
    } catch {}
    // Auto-assign color if none pre-assigned
    if (!existingColorKey) {
      const available = COLORS.filter(c => !takenColors.includes(c.key))
      if (available.length > 0) {
        const pick = available[Math.floor(Math.random() * available.length)]
        setSelectedColor(pick.key)
      }
    }
  }, [])

  function requireName() {
    return true  // name comes from session, always present
  }

  function updateBagWeight(i: number, val: string) {
    setBagWeights(prev => { const next = [...prev]; next[i] = val; return next })
  }
  function addWeightSlot()        { setBagWeights(prev => [...prev, ""]) }
  function removeWeightSlot(i: number) { setBagWeights(prev => prev.filter((_, idx) => idx !== i)) }

  const [enrouteSent, setEnrouteSent] = useState(enrouteAlreadySent)

  async function handleNotifyEnroute() {
    if (!requireName()) return
    setSubmitting("enroute")
    const fd = new FormData()
    fd.append("bookingId",  bookingId)
    fd.append("driverName", driverName.trim())
    await notifyPickupEnroute(fd)
    setEnrouteSent(true)
    setSubmitting(null)
  }

  async function handlePickup() {
    let valid = requireName()
    if (!hasCustomerPickupPhoto) { setCustomerPickupPhotoErr(true); valid = false }
    if (!selectedColor) { setColorError(true); valid = false }
    if (!valid) return
    setSubmitting("pickup")
    const fd = new FormData()
    fd.append("bookingId",      bookingId)
    fd.append("driverName",     driverName.trim())
    fd.append("actualBagCount", String(actualBagCount))
    fd.append("colorKey",       selectedColor)
    await confirmPickup(fd)
    setSubmitting(null)
  }

  async function handleDropoff(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault()
    let valid = requireName()
    // Facility drop-offs (e.g. Spin Cycle's own staff) don't need a placement photo.
    if (dropoffLocation !== "facility" && !hasWarehouseDropoffPhoto) { setWarehouseDropoffPhotoErr(true); valid = false }
    if (!allSlotsWeighed || totalWeight <= 0) { setWeightError(true); valid = false }
    if (!valid) return
    setWeightError(false)
    setSubmitting("dropoff")
    const fd = new FormData(e.currentTarget)
    fd.set("driverName",       driverName.trim())
    fd.set("weightLbs",        totalWeight.toFixed(2))
    fd.set("dropoffLocation",  dropoffLocation)
    if (floorPhotoUrl) fd.set("floorPhotoUrl", floorPhotoUrl)
    await confirmDropoff(fd)
    setSubmitting(null)
  }

  async function handleDeliveryStart() {
    if (!requireName()) return
    setSubmitting("start")
    const fd = new FormData()
    fd.append("bookingId",   bookingId)
    fd.append("driverName",  driverName.trim())
    fd.append("nextStatus",  "out_for_delivery")
    await confirmDelivery(fd)
    setSubmitting(null)
  }

  async function handleDelivered() {
    if (!requireName()) return
    if (!hasDeliveryPhoto) { setDeliveryPhotoErr(true); return }
    setSubmitting("delivered")
    const fd = new FormData()
    fd.append("bookingId",  bookingId)
    fd.append("driverName", driverName.trim())
    fd.append("nextStatus", "delivered")
    await confirmDelivery(fd)
    setSubmitting(null)
  }

  // Phase logic
  // "Needs drop-off" is a genuinely different state from "hasn't been picked
  // up yet" — the old inPickupFlow lumped both together, so an order that
  // was 100% untouched (allPending, e.g. overdue and never started) showed
  // the exact same "Pickup in progress / Complete drop-off" banner as one
  // the driver had actually picked up and was en route with. That's what
  // made an untouched order look like it was already mid-flow.
  const needsDropoff   = somePickedUp || (allPickedUp && !allAtWarehouse && !allAtFacility)
  const inPickupFlow   = allPending || needsDropoff
  // A "ready" order that already has a delivery driver assigned (which is
  // the only way this page gets reached for a "ready" booking — see
  // getDriverQueue's deliveriesQuery, which includes "ready" alongside
  // "ready_at_warehouse"/"out_for_delivery" specifically so directly-assigned
  // deliveries show up without waiting on a warehouse transport run) is
  // meant to be actionable immediately, not just a status to wait on.
  // Previously this state fell through to a dead-end "Ready at Facility"
  // banner with no button — the driver had no way to start delivery or take
  // the delivery photo, even though confirmDelivery already supports
  // advancing straight from "ready" to "out_for_delivery".
  const inDeliveryFlow = allReady || allReadyAtWarehouse || allOutForDel
  const showPickup     = inPickupFlow   && !isDeliveryDay
  const showDelivery   = inDeliveryFlow && !isPickupDay
  const dropoffWord    = dropoffLocation === "facility" ? "facility" : "warehouse"
  const facilityMapsUrl = facilityAddress
    ? `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(facilityAddress)}`
    : null
  const isPastPickup   = !!pickupDate && pickupDate < today

  // Banner
  const todayBanner =
    isPickupDay     ? { label: "Today: Pickup",     sub: `Weigh + drop at ${dropoffWord} · delivery ${deliveryDate}`,  bg: "bg-[#E8726A]", icon: "📦" }
  : isDeliveryDay   ? { label: "Today: Delivery",   sub: "Collect clean bags from warehouse · return to customer",     bg: "bg-[#0D2240]", icon: "🚐" }
  : needsDropoff    ? { label: "Pickup in progress",sub: `Complete ${dropoffWord} drop-off`,                           bg: "bg-orange-500", icon: "⏳" }
  : allPending      ? { label: isPastPickup ? "Pickup Overdue" : "Upcoming Pickup", sub: "Pick up from customer",     bg: isPastPickup ? "bg-red-500" : "bg-orange-500", icon: isPastPickup ? "⚠️" : "📦" }
  : allAtWarehouse  ? { label: "At Warehouse",      sub: "Waiting for transport run to assign to facility",            bg: "bg-amber-500",  icon: "🏪" }
  : allAtFacility && !allReady
                    ? { label: "Being Processed",   sub: `At facility${assignedFacilityName ? ` (${assignedFacilityName})` : ""} · delivery ${deliveryDate}`, bg: "bg-purple-600", icon: "🏭" }
  : allReady && !allReadyAtWarehouse && !allOutForDel
                    ? { label: "Ready for Delivery", sub: "Collect the bags and start your delivery run below",        bg: "bg-green-600",  icon: "✅" }
  : null

  return (
    <div className="space-y-4">

      {/* ── Banner ── */}
      {todayBanner && !allDone && (
        <div className={`${todayBanner.bg} rounded-2xl px-5 py-3 flex items-center gap-3`}>
          <span className="text-2xl">{todayBanner.icon}</span>
          <div>
            <p className="text-white font-extrabold text-lg uppercase tracking-wide">{todayBanner.label}</p>
            <p className="text-white/70 text-sm">{todayBanner.sub}</p>
          </div>
        </div>
      )}

      {/* Driver name read from session — no input needed */}

      {/* ══════════════════════════════════════════════════════════════ */}
      {/* PICKUP PHASE                                                   */}
      {/* ══════════════════════════════════════════════════════════════ */}
      {showPickup && (
        <div className="rounded-2xl overflow-hidden border-2 border-[#E8726A]">
          <div className="bg-[#E8726A] px-5 py-3 flex items-center gap-3">
            <span className="text-2xl">📦</span>
            <div>
              <p className="text-white font-extrabold text-lg uppercase tracking-wide">Pickup Phase</p>
              <p className="text-white/80 text-sm">Collect bags from customer · weigh · drop at {dropoffWord}</p>
            </div>
          </div>

          <div className="bg-white p-5 space-y-5">

            {/* On my way — notify customer BEFORE arrival so they have time to put laundry out */}
            {allPending && (
              enrouteSent ? (
                <div className="bg-teal-50 border border-teal-200 rounded-xl px-4 py-3 text-center">
                  <p className="text-teal-700 font-bold text-sm">✅ Customer notified you're on the way</p>
                </div>
              ) : (
                <button type="button" onClick={handleNotifyEnroute} disabled={submitting === "enroute"}
                  className="w-full bg-white border-2 border-[#E8726A] hover:bg-[#E8726A]/5 disabled:opacity-50 text-[#E8726A] font-extrabold py-3.5 rounded-2xl text-base transition-colors">
                  {submitting === "enroute" ? "Notifying…" : "🚗 On My Way — Notify Customer"}
                </button>
              )
            )}

            {/* Step 1: Collect from customer */}
            {allPending && (
              <div className="space-y-3">
                <div>
                  <p className="text-base font-extrabold text-[#0D2240] mb-0.5">Step 1 — Collect from customer</p>
                  <p className="text-sm text-gray-500">Label all {bags.length} bag{bags.length !== 1 ? "s" : ""}, take a photo, then confirm.</p>
                  <p className="text-xs text-gray-400 mt-0.5">This photo goes to the customer as pickup proof — just the bags where you found them, no people, faces, or house interior.</p>
                </div>
                <div className={`rounded-xl overflow-hidden border-2 ${customerPickupPhotoErr ? "border-red-400" : hasCustomerPickupPhoto ? "border-green-400" : "border-gray-200"}`}>
                  <PhotoUploader bookingId={bookingId} action={recordPhotoEvent}
                    eventType="photo_customer_pickup" label="📷 Photo at Customer"
                    initialPhotoUrl={existingCustomerPickupPhotoUrl}
                    onPhotoUploaded={() => { setHasCustomerPickupPhoto(true); setCustomerPickupPhotoErr(false) }} />
                  <PhotoRequired taken={hasCustomerPickupPhoto} error={customerPickupPhotoErr} />
                </div>

                {/* Color key — pre-assigned, driver just matches. If they're
                    physically out of that color's stickers, "Change color"
                    lets them pick a different one still unused by another
                    order today, rather than being stuck. */}
                {(() => {
                  const color = COLORS.find(c => c.key === selectedColor)
                  if (!color) return (
                    <div className="rounded-xl p-4 border-2 border-red-400 bg-red-50 space-y-2">
                      <p className="text-sm font-bold text-red-600 uppercase tracking-wide">⚠ No color assigned</p>
                      <p className="text-sm text-red-500">Pick a color below to continue.</p>
                      <ColorPicker
                        selectedColor={selectedColor}
                        takenColors={takenColors}
                        onSelect={c => { setSelectedColor(c); setColorError(false) }}
                      />
                    </div>
                  )
                  return (
                    <div className="rounded-xl overflow-hidden border-2 border-gray-200">
                      {/* Header */}
                      <div className="px-4 pt-4 pb-3" style={{ background: color.hex + "18" }}>
                        <div className="flex items-start justify-between gap-2 mb-2">
                          <p className="text-[10px] font-bold text-gray-500 uppercase tracking-widest">Color Key Sticker</p>
                          <button
                            type="button"
                            onClick={() => setShowColorPicker(o => !o)}
                            className="text-[11px] font-bold text-[#0D2240]/60 hover:text-[#0D2240] underline underline-offset-2 shrink-0"
                          >
                            {showColorPicker ? "Cancel" : "Out of stock? Change color"}
                          </button>
                        </div>
                        {/* Big swatch + label */}
                        <div className="flex items-center gap-4">
                          <span className="w-16 h-16 rounded-2xl shadow-md ring-4 ring-white shrink-0"
                            style={{ background: color.hex }} />
                          <div>
                            <p className="text-[10px] font-semibold text-gray-500 uppercase tracking-widest">Use the</p>
                            <p className="font-black text-[#0D2240] leading-none" style={{ fontSize: "clamp(1.6rem, 7vw, 2.2rem)" }}>
                              {color.label.toUpperCase()}
                            </p>
                            <p className="text-[10px] font-semibold text-gray-500 uppercase tracking-widest">sticker</p>
                          </div>
                        </div>
                      </div>
                      {showColorPicker ? (
                        <div className="bg-white px-4 py-3 border-t border-gray-100">
                          <ColorPicker
                            selectedColor={selectedColor}
                            takenColors={takenColors}
                            onSelect={c => { setSelectedColor(c); setShowColorPicker(false); setColorError(false) }}
                          />
                        </div>
                      ) : (
                        <div className="bg-gray-50 px-4 py-2.5 border-t border-gray-100">
                          <p className="text-sm text-gray-500">
                            Apply <span className="font-bold" style={{ color: color.hex }}>{color.label}</span> stickers to all {bags.length} bag{bags.length !== 1 ? "s" : ""} in this order. Each order uses a unique color.
                          </p>
                        </div>
                      )}
                    </div>
                  )
                })()}

                {/* Bag count confirmation */}
                <div className="bg-gray-50 border-2 border-gray-200 rounded-xl p-4">
                  <p className="text-sm font-bold text-gray-600 uppercase tracking-wide mb-3">
                    Actual Bag Count <span className="text-[#E8726A]">*</span>
                  </p>
                  <div className="flex items-center justify-between gap-4">
                    <button type="button"
                      onClick={() => setActualBagCount(c => Math.max(1, c - 1))}
                      className="w-12 h-12 rounded-xl bg-white border-2 border-gray-200 hover:border-[#E8726A] text-[#0D2240] font-extrabold text-2xl flex items-center justify-center transition-colors">
                      −
                    </button>
                    <div className="flex-1 text-center">
                      <p className="text-4xl font-black text-[#0D2240] font-mono leading-none">{actualBagCount}</p>
                      <p className="text-sm text-gray-500 mt-1">
                        {actualBagCount === bags.length
                          ? "matches booking"
                          : actualBagCount > bags.length
                            ? <span className="text-amber-600 font-semibold">+{actualBagCount - bags.length} extra vs booking</span>
                            : <span className="text-red-500 font-semibold">{bags.length - actualBagCount} fewer than booked</span>}
                      </p>
                    </div>
                    <button type="button"
                      onClick={() => setActualBagCount(c => c + 1)}
                      className="w-12 h-12 rounded-xl bg-white border-2 border-gray-200 hover:border-[#E8726A] text-[#0D2240] font-extrabold text-2xl flex items-center justify-center transition-colors">
                      +
                    </button>
                  </div>
                </div>

                <button onClick={handlePickup} disabled={submitting === "pickup"}
                  className="w-full bg-[#E8726A] hover:bg-[#d45f57] disabled:opacity-50 text-white font-extrabold py-4 rounded-2xl text-lg transition-colors">
                  {submitting === "pickup" ? "Confirming…" : `📦 Confirm Pickup of ${actualBagCount} Bag${actualBagCount !== 1 ? "s" : ""}`}
                </button>
              </div>
            )}

            {/* Step 2: Weigh + drop */}
            {(allPickedUp || somePickedUp) && !allAtWarehouse && !allAtFacility && (
              <form onSubmit={handleDropoff} className="space-y-4">
                <div>
                  <p className="text-base font-extrabold text-[#0D2240] mb-0.5">
                    Step 2 — Weigh &amp; drop at {dropoffLocation === "facility" ? "facility" : "warehouse"}
                  </p>
                  <p className="text-sm text-gray-500">
                    Weigh each bag{dropoffLocation === "facility" ? "" : ", take a photo showing where you placed them"}, then confirm. <span className="font-bold text-[#E8726A]">Weighing is required.</span>
                  </p>
                </div>

                <div className={`rounded-xl px-4 py-3 flex items-start gap-2 ${dropoffLocation === "facility" ? "bg-purple-50 border border-purple-200" : "bg-amber-50 border border-amber-200"}`}>
                  <span className="text-xl shrink-0">{dropoffLocation === "facility" ? "🏭" : "🏪"}</span>
                  <div>
                    <p className={`text-sm font-bold uppercase tracking-wide ${dropoffLocation === "facility" ? "text-purple-800" : "text-amber-800"}`}>
                      Drop-off: {dropoffLocation === "facility" ? assignedFacilityName || "Laundry Facility" : "WashFold Warehouse"}
                    </p>
                    <p className={`text-sm mt-0.5 ${dropoffLocation === "facility" ? "text-purple-700" : "text-amber-700"}`}>
                      {dropoffLocation === "facility"
                        ? "Leave bags at the facility — processing starts here."
                        : "Leave bags here — a transport run will move them to the laundry facility."}
                    </p>
                    {dropoffLocation === "facility" && facilityMapsUrl && (
                      <div className="mt-2">
                        <p className="text-sm text-purple-800">{facilityAddress}</p>
                        <a
                          href={facilityMapsUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="mt-2 inline-flex min-h-11 items-center rounded-xl bg-purple-800 px-4 text-sm font-bold text-white hover:bg-purple-900"
                        >
                          Facility Maps →
                        </a>
                      </div>
                    )}
                  </div>
                </div>

                <div>
                  <label className="block text-sm font-bold text-gray-600 uppercase tracking-wide mb-2">
                    Bag Weights (lbs) <span className="text-[#E8726A]">*</span>
                  </label>
                  <div className="space-y-2">
                    {bagWeights.map((w, i) => {
                      const isPrimary = i < bags.length
                      const hasValue  = parseFloat(w) > 0
                      return (
                        <div key={i} className="flex items-center gap-2">
                          <span className={`w-14 shrink-0 text-sm font-bold uppercase tracking-wide ${isPrimary ? "text-gray-600" : "text-[#E8726A]"}`}>
                            {isPrimary ? `Bag ${i + 1}` : `Extra ${i - bags.length + 1}`}
                          </span>
                          {/* step="0.01" — a digital scale reads two decimal
                              places (e.g. 17.85 lbs). step="0.1" made the
                              browser silently reject/round any 2-decimal
                              value to the nearest tenth (17.85 -> 17.80),
                              quietly changing what the driver typed. */}
                          <input type="number" step="0.01" min="0.01" value={w}
                            onChange={e => updateBagWeight(i, e.target.value)} placeholder="0.0"
                            className={`flex-1 rounded-xl border-2 px-3 py-2.5 text-center text-2xl font-bold font-mono text-[#0D2240] focus:outline-none transition-colors
                              ${hasValue ? "border-green-400 bg-green-50" : "border-gray-200 focus:border-[#E8726A]"}`} />
                          <span className="shrink-0 text-base font-semibold text-gray-500">lbs</span>
                          {!isPrimary && (
                            <button type="button" onClick={() => removeWeightSlot(i)}
                              className="shrink-0 w-8 h-8 rounded-lg bg-red-50 hover:bg-red-100 text-red-400 font-bold text-base flex items-center justify-center">✕</button>
                          )}
                        </div>
                      )
                    })}
                  </div>
                  <button type="button" onClick={addWeightSlot}
                    className="w-full mt-1 py-2.5 rounded-xl border-2 border-dashed border-gray-200 hover:border-[#E8726A] hover:bg-orange-50 text-gray-500 hover:text-[#E8726A] text-base font-bold transition-colors">
                    + Add weight
                  </button>
                  <div className={`mt-3 rounded-xl px-4 py-3 flex items-center justify-between ${allSlotsWeighed && totalWeight > 0 ? "bg-[#0D2240]" : "bg-gray-100"}`}>
                    <span className={`text-base font-bold ${allSlotsWeighed && totalWeight > 0 ? "text-white/70" : "text-gray-400"}`}>Total</span>
                    <span className={`text-2xl font-black font-mono ${allSlotsWeighed && totalWeight > 0 ? "text-[#E8726A]" : "text-gray-300"}`}>
                      {totalWeight > 0 ? `${totalWeight.toFixed(2)} lbs` : "— lbs"}
                    </span>
                  </div>
                  <input type="hidden" name="bookingId" value={bookingId} />
                  <input type="hidden" name="weightLbs" value={totalWeight.toFixed(2)} />
                  {weightError && (
                    <p className="text-red-500 text-sm font-semibold mt-2">⚠ Enter weight for all bags before confirming — weighing is required</p>
                  )}
                </div>

                {/* Floor photo — internal only. Placed right before the
                    confirm button, after weighing, so the driver photographs
                    the bags in their final placed/weighed state rather than
                    mid-process. */}
                <div className={`rounded-xl overflow-hidden border-2 ${warehouseDropoffPhotoErr && dropoffLocation !== "facility" ? "border-red-400" : hasWarehouseDropoffPhoto ? "border-green-400" : "border-gray-200"}`}>
                  <PhotoUploader bookingId={bookingId} action={recordPhotoEvent}
                    eventType="photo_facility_dropoff"
                    label={dropoffLocation === "facility" ? "📷 Photo (optional)" : "📷 Photo — where you placed the bags at the warehouse (internal)"}
                    initialPhotoUrl={existingFloorPhotoUrl}
                    onPhotoUploaded={(url?: string) => {
                      setHasWarehouseDropoffPhoto(true)
                      setWarehouseDropoffPhotoErr(false)
                      if (url) setFloorPhotoUrl(url)
                    }} />
                  {dropoffLocation !== "facility" && <PhotoRequired taken={hasWarehouseDropoffPhoto} error={warehouseDropoffPhotoErr} />}
                  {hasWarehouseDropoffPhoto && (
                    <p className="text-[10px] text-gray-400 px-3 pb-2">🔒 Internal only — not visible to customer</p>
                  )}
                </div>

                <button type="submit" disabled={submitting === "dropoff"}
                  className="w-full bg-amber-500 hover:bg-amber-600 disabled:opacity-50 text-white font-extrabold py-4 rounded-2xl text-lg transition-colors">
                  {submitting === "dropoff"
                    ? "Saving…"
                    : dropoffLocation === "facility"
                      ? `🏭 Confirm Facility Drop-off · ${totalWeight > 0 ? totalWeight.toFixed(2) + " lbs" : "enter weights"}`
                      : `🏪 Confirm Warehouse Drop-off · ${totalWeight > 0 ? totalWeight.toFixed(2) + " lbs" : "enter weights"}`}
                </button>
              </form>
            )}
          </div>
        </div>
      )}

      {/* ── Waiting states ── */}
      {allAtWarehouse && (
        <div className="bg-amber-50 border-2 border-amber-200 rounded-2xl p-5 text-center">
          <p className="text-amber-700 font-extrabold text-xl">🏪 At Warehouse</p>
          <p className="text-amber-600 text-base mt-1">Bags are at the warehouse. A transport run will move them to the laundry facility.</p>
          {deliveryDate && <p className="text-amber-500 text-sm mt-2">Scheduled delivery: {deliveryDate}</p>}
        </div>
      )}

      {allAtFacility && !allReady && (
        <div className="bg-purple-50 border-2 border-purple-200 rounded-2xl p-5 text-center">
          <p className="text-purple-700 font-extrabold text-xl">🏭 Being Processed</p>
          <p className="text-purple-600 text-base mt-1">
            Washing, drying &amp; folding{assignedFacilityName ? ` at ${assignedFacilityName}` : ""}.
          </p>
          {deliveryDate && <p className="text-purple-500 text-sm mt-2">Scheduled delivery: {deliveryDate}</p>}
        </div>
      )}

      {/* ══════════════════════════════════════════════════════════════ */}
      {/* DELIVERY PHASE                                                 */}
      {/* Completed entirely in this app — photo + confirm button for    */}
      {/* both legs. Shipday is admin-only now (route ordering), so       */}
      {/* there's no longer a second app racing to close the same order. */}
      {/* ══════════════════════════════════════════════════════════════ */}
      {showDelivery && (
        <div className="rounded-2xl overflow-hidden border-2 border-[#0D2240]">
          <div className="bg-[#0D2240] px-5 py-3 flex items-center gap-3">
            <span className="text-2xl">🚐</span>
            <div>
              <p className="text-white font-extrabold text-lg uppercase tracking-wide">Delivery Phase</p>
              <p className="text-white/70 text-sm">Collect clean bags from warehouse · deliver to customer</p>
            </div>
          </div>

          <div className="bg-white p-5 space-y-5">

            {/* Step 1: Collect the finished bags — from the warehouse if this
                order went through a transport run (allReadyAtWarehouse), or
                directly from the facility if it's a direct-assigned delivery
                that skipped the warehouse leg entirely (allReady). Either
                way this is the same action: confirm you have the bags, then
                start the delivery run — confirmDelivery already accepts
                "ready" as a valid starting status for this transition. */}
            {(allReadyAtWarehouse || (allReady && !allReadyAtWarehouse && !allOutForDel)) && (
              <div className="space-y-3">
                <div className="bg-teal-50 border border-teal-200 rounded-xl p-4 text-center">
                  <p className="text-teal-700 font-extrabold">✅ Bags ready{allReadyAtWarehouse ? " at warehouse" : ""}!</p>
                  <p className="text-teal-600 text-base mt-0.5">
                    {allReadyAtWarehouse
                      ? "Go to the warehouse and collect the clean bags."
                      : `Go to${assignedFacilityName ? ` ${assignedFacilityName}` : " the facility"} and collect the clean bags.`}
                  </p>
                </div>
                <div>
                  <p className="text-base font-extrabold text-[#0D2240] mb-0.5">
                    Step 1 — Collect from {allReadyAtWarehouse ? "warehouse" : "facility"}
                  </p>
                  <p className="text-sm text-gray-500">Start the delivery run once you have the bags.</p>
                </div>
                <button onClick={handleDeliveryStart} disabled={submitting === "start"}
                  className="w-full bg-[#0D2240] hover:bg-[#1a3a5c] disabled:opacity-50 text-white font-extrabold py-4 rounded-2xl text-lg transition-colors">
                  {submitting === "start" ? "Starting…" : "🚐 Start Delivery Run"}
                </button>
              </div>
            )}

            {/* Step 2: Deliver to customer */}
            {allOutForDel && (
              <div className="space-y-3">
                <div className="bg-blue-50 border border-blue-200 rounded-xl p-4 text-center">
                  <p className="text-blue-700 font-extrabold">🚐 Out for delivery</p>
                  <p className="text-blue-600 text-base mt-0.5">Head to the customer and hand over the clean bags.</p>
                </div>
                <div>
                  <p className="text-base font-extrabold text-[#0D2240] mb-0.5">Step 2 — Deliver to customer</p>
                  <p className="text-sm text-gray-500">Take a photo at the customer's door, then confirm delivery.</p>
                  <p className="text-xs text-gray-400 mt-0.5">This photo goes to the customer as delivery proof — just the bags at the door, no people, faces, or house interior.</p>
                </div>
                <div className={`rounded-xl overflow-hidden border-2 ${deliveryPhotoErr ? "border-red-400" : hasDeliveryPhoto ? "border-green-400" : "border-gray-200"}`}>
                  <PhotoUploader bookingId={bookingId} action={recordPhotoEvent}
                    eventType="photo_customer_delivery" label="📷 Photo at Customer — Delivery"
                    initialPhotoUrl={existingDeliveryPhotoUrl}
                    onPhotoUploaded={() => { setHasDeliveryPhoto(true); setDeliveryPhotoErr(false) }} />
                  <PhotoRequired taken={hasDeliveryPhoto} error={deliveryPhotoErr} />
                </div>
                <button onClick={handleDelivered} disabled={submitting === "delivered"}
                  className="w-full bg-green-600 hover:bg-green-700 disabled:opacity-50 text-white font-extrabold py-4 rounded-2xl text-lg transition-colors">
                  {submitting === "delivered" ? "Confirming…" : "🎉 Confirm Delivered to Customer"}
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {allDone && (
        <div className="bg-green-50 border-2 border-green-300 rounded-2xl p-6 text-center">
          <p className="text-green-700 font-extrabold text-2xl">🎉 Order Complete</p>
          <p className="text-green-600 text-base mt-1">All bags delivered successfully.</p>
        </div>
      )}
    </div>
  )
}
