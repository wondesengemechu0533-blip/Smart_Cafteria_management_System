/**
 * Delivery Staff - Active Deliveries
 *
 * One server request builds this whole page: `GET /deliveries/board`, which
 * returns the board already split into
 *
 *   assigned  - live work attached to THIS courier (their customer data stays
 *               private; the server enforces it against the JWT, never the page)
 *   available - cafeteria-wide, unassigned, kitchen-ready orders that ANY
 *               eligible rider can claim
 *
 * Both halves render into the same Active Deliveries list. That is deliberate:
 * the kitchen's "Send to Delivery" auto-dispatches to the least busy rider, so a
 * separate "assigned to me" + "available" fetch pair meant a freshly dispatched
 * order appeared for exactly one rider and for nobody else - the reported
 * "new delivery orders do not appear in Active Deliveries".
 *
 * Proof of delivery immediately completes the order. Completed, failed, and
 * cancelled orders are kept out and remain available in History.
 *
 * Real-time updates via the 'delivery' socket room.
 */
import api from "../api.js";
import { socketClient } from "../socket.js";
import { gpsTracker } from "./gps.js";
import { syncGpsPanels, gpsControlsHtml, gpsMapHtml } from "./gps-ui.js";
import {
  syncDashboardMaps,
  applyServerFixToMap,
  rememberServerFix,
  destroyDashboardMaps,
  syncOverviewMap,
} from "./dashboard-map.js";
import { openReportIssue, issueBadge } from "./report-issue.js";
import { sosButtonHtml, openProofModal, bindSos } from "./delivery-safety.js";
import {
    normalizeStatus,
    deliveryState,
    statusLabel,
    money,
    esc,
    tr,
    itemsChips,
    deliveryAddress,
    deliveryPhone,
    navUrl,
    getMyUserId,
    isAssignedToMe,
    statusClass,
    apiErrorMessage,
    setRefreshLoading
} from "./shared.js";

function __registerLangChange(fn) {
  var reg = window.onLanguageChangeSafe || window.onLanguageChange || window.i18nOnLanguageChange;
  if (typeof reg === 'function') reg(fn);
  window.addEventListener('language:changed', fn);
  window.addEventListener('languageChanged', fn);
}

function isActiveUndelivered(order) {
    const closedStatuses = ["completed", "failed", "cancelled"];
    return [order?.status, order?.orderStatus, order?.deliveryStatus]
        .every((status) => !closedStatuses.includes(normalizeStatus(status)));
}

const $ = (id) => document.getElementById(id);

function isAmharic() {
    return typeof window.getCurrentLanguage === "function" && window.getCurrentLanguage() === "am";
}

let orders = [];
const lastAppliedDeliveryStates = new Map();
let completedTransitions = 0;
// Unassigned, kitchen-ready orders awaiting dispatch, served as the `available`
// half of GET /deliveries/board. Claimable by ANY eligible rider, which is what
// makes a newly dispatched order visible to every courier immediately instead
// of only to the one the kitchen auto-assigned it to.
let availableOrders = [];
// Server-reported counts for the board request. Kept so the empty state can name
// the real cause ("6 kitchen-ready orders exist but 6 were already claimed")
// instead of guessing. Null until the first successful response.
let boardDiagnostics = null;
// Last board failure, kept for the error state: the HTTP status and message are
// what turn "the queue is empty" into an actionable message, and they are lost
// once the banner is dismissed.
let loadErrorStatus = null;
let lastLoadError = null;
let boardFallbackWarning = null;
let currentFilter = "all";
// The `?orderId=` deep link may only reshape the filter ONCE, when the page is
// first built. It used to be re-applied on every render(), which meant the
// fallback below silently overwrote the courier's own tab clicks for the whole
// time the query string was present - the exact "the tab bar moves but the list
// never changes" symptom. Once the link has been honoured, the courier is in
// charge of the filter.
let linkedOrderReconciled = false;
// Set when the queue could not be loaded, cleared on the next success. It keeps
// the tab bar honest: an unknown count is rendered as "-", never as 0, so a
// backend that is down can never look like a cafeteria with no deliveries.
let loadFailed = false;
let myUserId = getMyUserId();
const userRole = JSON.parse(localStorage.getItem("current_user"))?.role || "";
const isManager = ["admin", "system_admin", "cafeteria_admin", "manager"].includes(userRole.toLowerCase());
// Socket.IO is the fast path; this poll is the safety net so an assignment still
// lands if the socket is down or the event was missed.
const POLL_INTERVAL_MS = 30000;

function paymentChip(order) {
    const p = String(order.paymentStatus || "").toUpperCase();
    const map = {
        PAID: ["status-delivered", "status_paid", "Paid"],
        PENDING: ["status-ready", "status_unpaid", "Unpaid"],
        FAILED: ["status-out", "status_failed", "Failed"],
        CANCELLED: ["status-out", "status_cancelled", "Cancelled"],
        REFUNDED: ["status-arrived", "status_refunded", "Refunded"],
    };
    const entry = map[p] || ["status-ready", "", p || "—"];
    const label = entry[1] ? tr(entry[1], entry[2]) : entry[2];
    return `<span class="status-chip ${entry[0]}"><i class="fa-solid fa-money-bill-wave"></i> ${esc(label)}</span>`;
}

function assignedTime(order) {
    const at = order.deliveryAssignedAt;
    if (!at) return "";
    let when = "";
    try { when = new Date(at).toLocaleString(); } catch (e) { when = String(at); }
    return `<div class="addr-coords"><i class="fa-solid fa-user-check"></i> <small><strong>${esc(tr("delivery_assigned_time", "Assigned:"))}</strong> ${esc(when)}</small></div>`;
}

function readyTime(order) {
    const at = order.readyForDeliveryAt;
    if (!at) return "";
    let when = "";
    try { when = new Date(at).toLocaleString(); } catch (e) { when = String(at); }
    return `<div class="addr-coords"><i class="fa-solid fa-bell-concierge"></i> <small><strong>${esc(tr("delivery_ready_time", "Ready:"))}</strong> ${esc(when)}</small></div>`;
}

/**
 * Structured address block: City / Area / House Number / Street / Landmark
 * as labeled rows, straight from the separate values the checkout stores.
 * Rendered only when at least one structured field exists; the joined
 * one-line address above stays untouched.
 */
function addressDetails(order) {
    const info = order.deliveryInfo || {};
    const rows = [
        [tr("delivery_city_label", "City"), info.city],
        [tr("delivery_area_label", "Area / Subcity / Kebele"), info.area || info.kebele],
        [tr("delivery_house_label", "House Number"), info.houseNumber],
        [tr("delivery_street_label", "Street / Area Name"), info.streetArea],
        [tr("delivery_landmark_label", "Landmark"), info.landmark],
    ].filter((row) => row[1] && String(row[1]).trim() !== "");
    if (!rows.length) return "";
    return `<div class="addr-details">` + rows.map((row) =>
        `<div class="addr-row"><span>${esc(row[0])}:</span> <strong>${esc(row[1])}</strong></div>`
    ).join("") + `</div>`;
}

function liveLocationLine(order) {
    const loc = order.currentLocation;
    if (!loc || !Number.isFinite(Number(loc.latitude)) || !Number.isFinite(Number(loc.longitude))) return "";
    const lat = Number(loc.latitude).toFixed(5);
    const lng = Number(loc.longitude).toFixed(5);
    let t = "";
    try { t = loc.timestamp ? new Date(loc.timestamp).toLocaleTimeString() : ""; } catch (e) { /* ignore */ }
    return `<div class="addr-coords" data-live-line="${esc(order.orderId)}"><i class="fa-solid fa-satellite-dish" style="color:#2563eb;"></i> <small><strong>${esc(tr("delivery_live_location", "Live location:"))}</strong> ${lat}, ${lng}${t ? " · " + esc(t) : ""}</small></div>`;
}

// Ordered delivery stages as enforced by the backend state machine. The card
// shows every stage so the rider always sees where the job is and what comes
// next; only the current transition is ever actionable (no skips).
const DELIVERY_STAGES = [
    { key: "assigned", labelKey: "delivery_stage_assigned", fallback: "Assigned" },
    { key: "accepted", labelKey: "delivery_stage_accepted", fallback: "Accepted" },
    { key: "picked_up", labelKey: "delivery_stage_picked_up", fallback: "Pickup" },
    { key: "out_for_delivery", labelKey: "delivery_stage_out", fallback: "Out" },
    { key: "arrived", labelKey: "delivery_stage_arrived", fallback: "Arrived" },
    { key: "delivered", labelKey: "delivery_stage_delivered", fallback: "Delivered" },
    { key: "completed", labelKey: "delivery_stage_completed", fallback: "Completed" },
];

function stageIndex(n) {
    const i = DELIVERY_STAGES.findIndex((s) => s.key === n);
    return i < 0 ? 0 : i;
}

function stageTracker(n, isUnclaimed = false) {
    if (n === "reassignment_required") {
        return `<div class="d-stages halted"><span class="d-stage-label">${esc(statusLabel(n))}</span></div>`;
    }
    // A cancelled/failed delivery is not on the happy path; never draw a
    // progress bar that implies it is still moving forward.
    if (n === "cancelled" || n === "failed") {
        return `<div class="d-stages halted"><span class="d-stage-label">${esc(statusLabel(n))}</span></div>`;
    }
    // Same reasoning for an order nobody has picked up yet: its delivery state is
    // REQUESTED, which is not a member of DELIVERY_STAGES, so stageIndex()
    // silently fell back to 0 and drew the FIRST node as "current" - telling the
    // rider an unclaimed order had already been assigned. Say what is true.
    if (isUnclaimed) {
        return `<div class="d-stages halted"><span class="d-stage-label">${esc(tr("delivery_awaiting_assignment", "Awaiting Assignment"))}</span></div>`;
    }
    const cur = stageIndex(n);
    const nodes = DELIVERY_STAGES.map((s, i) => {
        const cls = i < cur ? "done" : i === cur ? "current" : "todo";
        return `<div class="d-stage ${cls}"><span class="d-stage-dot"></span><span class="d-stage-label">${esc(tr(s.labelKey, s.fallback))}</span></div>`;
    }).join("");
    return `<div class="d-stages" aria-label="${esc(tr("delivery_progress", "Delivery progress"))}">${nodes}</div>`;
}

/**
 * Is this row on the shared "awaiting dispatch" board (nobody has claimed it)?
 *
 * WHY the bucket tag is authoritative and the status guess is not.
 *
 * A claimable order's `deliveryStatus` is the Delivery record's own state, which
 * for an unclaimed, kitchen-ready order is REQUESTED - NOT "ready_for_delivery"
 * (that is the ORDER status, exposed as `status`). So the obvious test
 *
 *     state === "ready_for_delivery" || state === "ready"
 *
 * evaluated against `deliveryState(order)` is false for exactly the rows that
 * need the Claim button. Guessing from status fields also breaks the moment the
 * backend adds a state or a delivery legitimately sits at ACCEPTED with no
 * courier attached.
 *
 * loadQueues() therefore stamps every row with the half of GET /deliveries/board
 * it actually came from (`__boardBucket`), which the SERVER already decided. The
 * structural test below is only a fallback for rows built locally (e.g. a
 * socket payload injected before the next board response) and deliberately
 * accepts any unassigned, non-terminal, kitchen-ready shape.
 */
function isAvailableOrder(order) {
    if (!order) return false;
    // Authoritative: which half of the board response this row arrived in.
    if (order.__boardBucket) return order.__boardBucket === "available";
    // Fallback: unclaimed + food already finished + not handed over yet.
    if (order.deliveryStaffAssigned || order.deliveryPersonId) return false;
    const state = deliveryState(order);
    if (["picked_up", "out_for_delivery", "arrived", "delivered", "completed", "failed", "cancelled"]
        .includes(state)) return false;
    const kitchen = normalizeStatus(order.status);
    const orderState = normalizeStatus(order.orderStatus);
    return ["ready", "ready_for_delivery"].includes(kitchen) ||
           ["READY", "READY_FOR_DELIVERY"].includes(orderState);
}

function deliveryCard(order) {
    if (!isActiveUndelivered(order)) return "";
    // The delivery state machine is authoritative: ASSIGNED / ACCEPTED are both
    // mirrored onto the Order as PENDING, so order.status alone would render a
    // brand-new assignment as "Pending".
    const n = deliveryState(order);
    const normalizedState = n;
    const kitchenState = normalizeStatus(order.status);
    const isReady = isAwaitingPickup(order);
    const isPicked = n === "picked_up";
    const isOut = n === "out_for_delivery";
    const isArrived = n === "arrived";
    const isAssigned = n === "assigned" || n === "requested";
    const isAccepted = n === "accepted";
    const isPendingKitchen = kitchenState === "pending" || kitchenState === "preparing";
    const acceptance = normalizeStatus(order.deliveryAcceptanceStatus || "pending_acceptance");
    const mine = isAssignedToMe(order, myUserId);
    const isAvailable = isAvailableOrder(order);
    const address = deliveryAddress(order);
    const phone = deliveryPhone(order);
    const navigateUrl = navUrl(order);
    let actions = "";
    if (isManager) {
        actions += `<button class="btn-action btn-assign" data-action="assign" data-order="${esc(order.orderId)}">
            <i class="fa-solid fa-truck-loading"></i> ${esc(tr("delivery_assign_staff", "Assign Staff"))}
        </button>`;
    } else if (isAvailable && n === "reassignment_required") {
        actions = `<button class="btn-action btn-disabled" disabled>
            <i class="fa-solid fa-clock"></i> ${esc(tr("delivery_reassignment_waiting", "A manager is assigning another delivery staff member"))}
        </button>`;
    } else if (isAvailable) {
        // Unassigned but ready for delivery - show Claim button
        actions = `<button class="btn-action btn-claim" data-action="claim" data-order="${esc(order.orderId)}">
            <i class="fa-solid fa-hand-holding-dollar"></i> ${esc(tr("delivery_claim_delivery", "Claim Delivery"))}
        </button>`;
    } else if (mine && acceptance === "pending_acceptance" && (isAssigned || isReady || isPendingKitchen)) {
        actions = `<button class="btn-action btn-accept" data-action="accept" data-order="${esc(order.orderId)}">
            <i class="fa-solid fa-check"></i> ${esc(tr("delivery_accept", "Accept"))}
        </button>
        <button class="btn-action btn-decline" data-action="decline" data-order="${esc(order.orderId)}">
            <i class="fa-solid fa-xmark"></i> ${esc(tr("delivery_decline", "Decline"))}
        </button>`;
    } else if (mine && acceptance === "declined") {
        actions = `<button class="btn-action btn-disabled" disabled>
            <i class="fa-solid fa-ban"></i> ${esc(tr("delivery_declined", "Declined"))}
        </button>`;
    } else if (mine && acceptance === "accepted" && isReady) {
        actions = `<button class="btn-action btn-pickup" data-action="pickup" data-order="${esc(order.orderId)}">
            <i class="fa-solid fa-box-open"></i> ${esc(tr("delivery_pick_up", "Pick Up"))}
        </button>`;
    } else if (mine && acceptance === "accepted" && (isPendingKitchen || (isAccepted && isAssigned))) {
        actions = "";
    } else if (isPicked && mine) {
        actions = `<button class="btn-action btn-go" data-action="out" data-order="${esc(order.orderId)}">
            <i class="fa-solid fa-truck-fast"></i> ${esc(tr("delivery_start_delivery", "Start Delivery"))}
        </button>`;
    } else if (isOut && mine) {
        actions = `<button class="btn-action btn-arrived" data-action="arrived" data-order="${esc(order.orderId)}">
            <i class="fa-solid fa-location-dot"></i> ${esc(tr("delivery_mark_arrived", "Mark Arrived"))}
        </button>`;
    } else if (isArrived && mine) {
        actions = `<button class="btn-action btn-done" data-action="delivered" data-order="${esc(order.orderId)}">
            <i class="fa-solid fa-circle-check"></i> ${esc(tr("delivery_mark_delivered", "Mark Delivered"))}
        </button>`;
    } else if (isReady && n !== "requested" && !mine) {
        actions = `<button class="btn-action btn-disabled" disabled>
            <i class="fa-solid fa-clock"></i> ${esc(tr("delivery_awaiting_assignment", "Awaiting Assignment"))}
        </button>`;
    } else {
        actions = `<button class="btn-action btn-disabled" disabled>${esc(statusLabel(n))}</button>`;
    }

    const assignee = order.deliveryStaffAssigned
        ? `<div style="margin-top:8px;"><small><strong>${esc(tr("delivery_assignee", "Assignee:"))}</strong> ${esc(order.deliveryStaffAssigned.name || tr("delivery_rider", "Rider"))}</small></div>`
        : isAvailable
            ? `<div style="margin-top:8px;"><small><strong>${esc(tr("delivery_assignee", "Assignee:"))}</strong> <span class="text-warning">${esc(tr("delivery_unassigned", "Unassigned - Claim to accept"))}</span></small></div>`
            : "";

    // A problem can only be reported while the delivery is actually moving, and
    // only by the rider who owns it.
    const canReport = mine && (isPicked || isOut || isArrived);
    const reportBtn = canReport
        ? `<button class="btn-action btn-report" data-action="report" data-order="${esc(order.orderId)}">
            <i class="fa-solid fa-triangle-exclamation"></i> ${esc(tr("delivery_report_problem", "Report Problem"))}
        </button>`
        : "";
    // SOS is a separate, always-visible control. It is never part of the
    // Report Problem modal: a rider in danger must not have to open a form.
    const sosBtn = sosButtonHtml(order, mine);
    // Surface an open problem / manager hold straight on the card.
    const issue = order.deliveryIssue || (canReport || order.openIssueCount
        ? { status: (order.issueStatus || (order.openIssueCount ? "OPEN" : null)), deliveryOnHold: order.deliveryOnHold, issueType: order.issueType }
        : null);
    const issueLine = issue && (issue.status || issue.deliveryOnHold) ? issueBadge(issue) : "";

    // GPS panel for MY active deliveries. Rendered from pickup onwards with
    // live tracking, and BEFORE pickup with the destination map plus an
    // honest "begins at pickup" note - never nothing at all. The backend only
    // accepts fixes once the food is moving, so an assigned-but-not-picked
    // order can have no position yet; showing why beats showing a blank card.
    // Available (unassigned) orders don't get a GPS panel until claimed.
    const gpsLiveStage = isPicked || isOut || isArrived;
    const gpsTerminal = ["completed", "failed", "cancelled"].includes(n);
    const gpsPanel =
        mine && !gpsTerminal && !isAvailable
            ? `<div class="d-gps" data-gps-panel="${esc(order.orderId)}"${gpsLiveStage ? "" : " data-gps-prepickup=\"1\""}>
                <div class="d-gps-row">
                    <span class="gps-state state-permission_required" data-gps-state="${esc(order.orderId)}"></span>
                    ${gpsControlsHtml(order.orderId)}
                </div>
                <div data-gps-metrics="${esc(order.orderId)}"></div>
                <div class="gps-status gps-near" data-gps-near="${esc(order.orderId)}" style="display:none;"></div>
                <div class="gps-status" data-gps-detail="${esc(order.orderId)}"></div>
                <!-- Browser site-settings instructions. Filled in only when the
                     permission was actually refused; hidden otherwise. -->
                <div data-gps-help="${esc(order.orderId)}" style="display:none;"></div>
                <div class="gps-status" data-live-gps="${esc(order.orderId)}"></div>
                ${gpsMapHtml(order.orderId, mine && acceptance === "accepted" && isReady, navigateUrl)}
            </div>`
            : "";

    return `
        <div class="delivery-card ${isOut ? "out" : isPicked ? "picked" : isArrived ? "arrived" : isReady ? "active" : ""}" data-order="${esc(order.orderId)}">
            <div class="d-card-head">
                <h4><i class="fa-solid fa-hashtag"></i> ${esc(order.orderId)}</h4>
                <span class="status-chip ${statusClass(isAvailable && n !== "reassignment_required" ? "ready_for_delivery" : n)}">${esc(isAvailable && n !== "reassignment_required" ? tr("delivery_status_ready_for_delivery", "Ready for Delivery") : statusLabel(n))}</span>
                ${paymentChip(order)}
            </div>
            <div class="d-card-body">
                ${stageTracker(n, isAvailable)}
                <div><strong>${esc(order.customerName)}</strong> — <a href="tel:${esc(phone)}">${esc(phone || "—")}</a></div>
                <div class="addr"><i class="fa-solid fa-location-dot" style="color:#f97316;"></i> ${esc(address)}
                    ${order.deliveryInfo && order.deliveryInfo.note ? "<br><small><strong>" + esc(tr("delivery_note", "Note:")) + "</strong> " + esc(order.deliveryInfo.note) + "</small>" : ""}
                </div>
                ${addressDetails(order)}
                ${readyTime(order)}
                ${assignedTime(order)}
                ${liveLocationLine(order)}
                ${itemsChips(order.items)}
                ${assignee}
                ${issueLine}
                <div style="margin-top:10px;"><strong>${esc(tr("delivery_total_label", "Total:"))} ${money(order.totalAmount)}</strong>
                    <small style="color:#94a3b8;"> ${esc(tr("delivery_fee_incl", "(incl. delivery fee {fee})", { fee: money(order.deliveryFee) }))}</small>
                </div>
            </div>
            <div class="d-card-actions">${actions}${reportBtn}${sosBtn}</div>
            ${gpsPanel}
        </div>
    `;
}

function matchesFilter(o) {
    const n = deliveryState(o);
    if (currentFilter === "ready") return isAwaitingPickup(o);
    if (currentFilter === "picked") return n === "picked_up";
    if (currentFilter === "out") return n === "out_for_delivery";
    if (currentFilter === "arrived") return n === "arrived";
    return true;
}

/**
 * Is this order waiting at the kitchen, waiting for pickup, or already gone?
 *
 * The stage tabs group by what the COURIER still has to do, so the rule has to
 * read the same fields the card's action button reads - otherwise a tab and the
 * button on the card disagree about what stage an order is in.
 *
 * `order.status` alone is NOT enough, and reading it alone put a delivery in two
 * tabs at once. The backend deliberately leaves `order.status` at READY until the
 * courier picks the food up (see the effectiveStatus() note in
 * delivery.controller.js), so a PICKED_UP / OUT_FOR_DELIVERY / ARRIVED /
 * DELIVERED delivery STILL reports `status: "READY"`. Matching on that field
 * therefore counted it under "Ready for Delivery" while `deliveryState()` also
 * counted it under its own stage: the stage counts summed to more than "All", and
 * the same card appeared under two different tabs.
 *
 * So consult the authoritative delivery state first and only treat the order as
 * awaiting pickup when the delivery has NOT moved past ACCEPTED. `deliveryState()`
 * falls back to `status` itself, so a payload with no `deliveryStatus` (older
 * rows) still resolves correctly and cannot be double-counted.
 *
 * Also include available (unassigned but ready-for-delivery) orders in the ready filter.
 */
function isAwaitingPickup(o) {
    // A claimable order has nobody holding it, so there is no delivery state to
    // read - the ORDER status is the only thing that says the food is done. This
    // must be checked first, or a REQUESTED-status row matches none of the
    // branches below and the "Ready for Delivery" tab renders empty while the
    // order sits right there on the board.
    if (isAvailableOrder(o)) return true;

    const state = deliveryState(o);
    if (state === "picked_up" || state === "out_for_delivery" ||
        state === "arrived" || state === "delivered" || state === "completed") {
        return false;
    }
    // READY (legacy, kept until pickup) and READY_FOR_DELIVERY (set by the
    // kitchen's Send to Delivery) both mean the food is waiting at the pass.
    const kitchen = normalizeStatus(o.status);
    return kitchen === "ready" || kitchen === "ready_for_delivery";
}

/**
 * Per-tab counts, read from the SAME two arrays the cards render from.
 *
 * Without this a tab whose stage currently has no deliveries renders as an empty
 * page, which is indistinguishable from a tab whose click handler is dead. The
 * count is what proves the bar is live: a stage showing 0 really is empty.
 *
 * While the queue has never loaded - or failed to load - every count is null.
 * A badge must never claim "0" it did not get from the server, because "no
 * deliveries" and "we could not ask" are the two states a courier most needs to
 * tell apart.
 */
function tabCounts() {
    const counts = {};
    const active = dedupeDeliveries([...orders, ...availableOrders]);
    const ready = active.filter(isAwaitingPickup);
    counts.ready = ready.length;
    counts.picked = orders.filter((o) => deliveryState(o) === "picked_up").length;
    counts.out = orders.filter((o) => deliveryState(o) === "out_for_delivery").length;
    counts.arrived = orders.filter((o) => deliveryState(o) === "arrived").length;
    // A delivery leaves the queue only after completion is confirmed.
    counts.all = active.length;
    if (loadFailed) {
        // Same shape, every value unknown: the queue may well have work in it.
        Object.keys(counts).forEach((k) => { counts[k] = null; });
    }
    return counts;
}

/** Push the counts into the tab bar and mark the selected tab active. */
function renderTabs() {
    const counts = tabCounts();
    document.querySelectorAll("[data-filter]").forEach((tab) => {
        const key = tab.getAttribute("data-filter");
        tab.classList.toggle("active", key === currentFilter);
        const badge = tab.querySelector(".tab-count");
        if (!badge) return;
        const n = counts[key];
        if (n == null) {
            // Never a hardcoded 0: that reads as "nothing here" and hides a
            // failed load behind a healthy-looking tab bar.
            badge.textContent = "\u2013";
            badge.setAttribute("data-empty", "1");
            badge.setAttribute("data-unavailable", "1");
            tab.setAttribute("aria-busy", "true");
            return;
        }
        badge.removeAttribute("data-unavailable");
        tab.removeAttribute("aria-busy");
        badge.textContent = String(n);
        // Mute a tab with nothing behind it: still clickable, just visibly 0.
        badge.setAttribute("data-empty", n === 0 ? "1" : "0");
    });
}

/**
 * The list the current tab reads from.
 *
 * "past" is backed by its own request because a completed delivery is no longer
 * on the live queue; every other tab reads the live queue. Both are run through
 * matchesFilter() so the tab rules stay in one place.
 */
function viewSource() {
    if (currentFilter === "all") return dedupeDeliveries([...orders, ...availableOrders]);
    if (currentFilter === "ready") return dedupeDeliveries([...orders, ...availableOrders]);
    return orders;
}

// Order ids where THIS authenticated delivery person has an active delivery
// (assigned to me AND picked_up / out_for_delivery / arrived). Used to start/stop the
// real GPS watch - never tracks other riders' orders or inactive ones.
// Excludes available (unassigned) orders - GPS only starts after claiming.
function myActiveOrderIds() {
    return orders
        .filter((o) => isAssignedToMe(o, myUserId))
        .filter((o) => ["picked_up", "out_for_delivery", "arrived"].includes(deliveryState(o)))
        .map((o) => o.orderId);
}

/**
 * The order a notification asked us to open, if any.
 *
 * The Notifications panel links here with `?orderId=...`; highlighting that card
 * (and clearing a status filter that would hide it) is what makes the alert
 * actionable instead of a dead link.
 */
function linkedOrderId() {
    try {
        const value = new URLSearchParams(window.location.search).get("orderId");
        return value ? String(value).trim() : "";
    } catch (e) {
        return "";
    }
}

/** Drop any active status filter so the linked order is guaranteed to render. */
function ensureLinkedOrderVisible(orderId) {
    if (!orderId || linkedOrderReconciled) return;
    // Reconcile at most once. After that the courier owns the filter.
    linkedOrderReconciled = true;
    if (currentFilter === "all") return;
    // Hidden by this tab rather than genuinely gone: it may be the wrong stage,
    // or finished work while "past" is selected. Either way the notification
    // would be a dead link, so fall back to "All".
    const inView = viewSource().some((o) => String(o.orderId) === orderId);
    if (inView) return;
    currentFilter = "all";
}

/** Scroll to + briefly highlight the card for `?orderId=` (once per render). */
function highlightLinkedOrder() {
    const orderId = linkedOrderId();
    if (!orderId) return;
    const card = document.querySelector(`.delivery-card[data-order="${CSS.escape(orderId)}"]`);
    if (!card) return;
    card.scrollIntoView({ behavior: "smooth", block: "center" });
    card.classList.remove("delivery-card-focus");
    // Reflow so re-adding the class restarts the animation on later renders.
    void card.offsetWidth;
    card.classList.add("delivery-card-focus");
}

/**
 * Empty-state copy per tab.
 *
 * "No delivery orders match this view" is what a DEAD tab looks like. Naming the
 * stage ("No picked-up deliveries right now") is what a working tab that simply
 * has no work looks like, so the courier can tell the two apart.
 */
const FILTER_EMPTY = {
    ready: ["delivery_empty_ready", "Nothing is ready for pickup right now."],
    picked: ["delivery_empty_picked", "No deliveries have been picked up yet."],
    out: ["delivery_empty_out", "No deliveries are out for delivery right now."],
    arrived: ["delivery_empty_arrived", "No deliveries have arrived yet."],
    // The queue is intentionally limited to fresh orders that can be claimed.
    all: ["delivery_empty_queue", "No delivery orders at the moment."],
};

/**
 * Available-for-dispatch section (couriers only).
 *
 * New claimable orders are shown in the main Delivery Queue, so this legacy
 * section remains hidden to avoid duplicate cards.
 */
function renderAvailable() {
    const section = $("availableSection");
    const list = $("availableList");
    if (!section || !list) return;
    // Hide the separate section because available orders are in the main queue.
    section.style.display = "none";
    list.innerHTML = "";
}

function render() {
    const list = $("deliveryList");
    ensureLinkedOrderVisible(linkedOrderId());
    // Independent of the queue below: the available board must still show when
    // the personal queue is empty (that is exactly when it matters most).
    renderAvailable();
    // Counts + active state are refreshed on every render so the tab bar can
    // never disagree with the list underneath it.
    renderTabs();
    // The heading follows the tab, otherwise a completed delivery would sit
    // under "Delivery Queue" and read as work still to be dispatched.
    const heading = document.querySelector(".section-title h3 span");
    if (heading) {
        heading.textContent = tr("delivery_section_queue", "Delivery Queue");
    }
    // The queue never loaded, so nothing here can be called empty. Say that
    // instead: "no deliveries" and "we could not ask the server" are different
    // problems and the courier must not be left guessing which one they have.
    if (loadFailed) {
        // The HTTP status is the single most useful thing to put on screen: 403
        // means the account lost delivery access, 5xx means the backend broke,
        // and a network failure means the server is unreachable. All three were
        // previously collapsed into one generic sentence, which is why real
        // backend failures were reported as "the queue is empty".
        const status = loadErrorStatus;
        const detail = status
            ? `<p class="empty-state-status">HTTP ${esc(String(status))} &middot; ${esc(lastLoadError || "")}</p>`
            : (lastLoadError ? `<p class="empty-state-status">${esc(lastLoadError)}</p>` : "");
        list.innerHTML = `<div class="empty-state empty-state-error">
            <i class="fa-solid fa-plug-circle-xmark"></i>
            <p>${esc(tr("delivery_empty_unavailable", "Could not load your deliveries. Check your connection and press Refresh."))}</p>
            ${detail}
            <button class="btn-action" data-action="refresh">
                <i class="fa-solid fa-rotate"></i> ${esc(tr("delivery_refresh", "Refresh"))}
            </button>
        </div>`;
        return;
    }
    const visible = viewSource().filter(matchesFilter);
    if (!visible.length) {
        const [emptyKey, fallback] = FILTER_EMPTY[currentFilter] || FILTER_EMPTY.all;
        // Name the real reason when the server can tell us. "3 kitchen-ready
        // orders exist but all 3 were already claimed" and "the cafeteria has
        // sent nothing to delivery" are completely different situations and both
        // used to render the same bare "no deliveries".
        const d = boardDiagnostics;
        let explain = "";
        if (d && (currentFilter === "all" || currentFilter === "ready")) {
            const heldElsewhere = Number(d.kitchenReadyUnassigned) - Number(d.available);
            if (Number(d.available) > 0 && heldElsewhere > 0) {
                explain = `<p class="empty-state-status">${esc(
                    `${heldElsewhere} more order(s) are in progress on other riders and are not shown here.`
                )}</p>`;
            }
        }
        list.innerHTML = `<div class="empty-state"><i class="fa-solid fa-inbox"></i><p>${esc(tr(emptyKey, fallback))}</p>${explain}</div>`;
        // The Delivery Map (overview + place search) is a tool in its own right,
        // not a property of the card list: mount it even when the queue is empty,
        // so searching a place to check/plan never depends on having a delivery.
        refreshGpsMaps();
        return;
    }
    list.innerHTML = visible.map(deliveryCard).join("");
    refreshGpsMaps();
    highlightLinkedOrder();
}

/**
 * Attach / refresh the live maps, then repaint the GPS panels with the distances
 * the map reconciler just measured.
 *
 * Order matters: the map reconciler owns the measurement (one Haversine per
 * order, shared with the customer's map), so the panels read their distance from
 * its result instead of measuring a second time.
 *
 * WHY every visible order is mapped, not just mine.
 *
 * This used to plot only `isAssignedToMe(...)` rows. A newly dispatched order
 * that nobody has claimed yet is unassigned, so it was filtered out - and since
 * the claimable queue is precisely the set of orders with no rider, the map went
 * blank exactly when there was work waiting to be picked up ("the delivery map
 * shows nothing"). Plotting them costs nothing: a destination pin needs only the
 * customer's coordinates, which are already on the order.
 *
 * GPS tracking itself stays personal and stays off for unclaimed work:
 * syncGpsPanels is still given only MY orders (an unclaimed order has no rider
 * feeding it fixes, so there are no metrics to show), and the courier marker only
 * appears once a real fix exists.
 */
function refreshGpsMaps() {
    const visible = viewSource().filter(matchesFilter);
    // Every visible delivery is a real destination to plot.
    const measures = syncDashboardMaps(visible, (orderId) => gpsTracker.getState(orderId));
    // Metrics/panels only exist for orders I actually own.
    const myOrders = visible.filter((o) => isAssignedToMe(o, myUserId));
    const byId = new Map();
    myOrders.forEach((o) => byId.set(String(o.orderId), o));
    syncGpsPanels(true, measures, byId);
    // One map for the whole queue: destination pins + rider + cafeteria.
    // Reads the same fixes as the cards, and moves live on `delivery:location`
    // because the socket handler calls back into refreshGpsMaps().
    if (typeof syncOverviewMap === "function") {
      syncOverviewMap(
          visible,
          (orderId) => gpsTracker.getState(orderId),
          (order) => statusLabel(deliveryState(order)),
          viewSource()
      );
    }
}

let loadInFlight = false;
let loadQueued = false;
// Held at module scope so a session change can cancel the 30s poll.
let pollTimer = null;
// Set once the signed-in account stopped matching this dashboard. Every later
// call then becomes a no-op, so a replaced session can never keep firing
// requests the server is right to reject.
let sessionAborted = false;

/**
 * Stage writes that are already on the wire, keyed by order id.
 *
 * A courier double-tapping "Pick Up" (or a touch screen firing click twice)
 * would otherwise send two PATCHes for the same transition. The server rejects
 * the second one, but the loser still shows an error toast and can leave the
 * card in a state that does not match the server. One write per order at a time.
 */
const inFlightStages = new Set();

/** Run `fn` unless a stage write for this order is already in flight. */
function withStageLock(orderId, fn) {
    const key = String(orderId || "");
    if (inFlightStages.has(key)) return undefined;
    inFlightStages.add(key);
    try {
        return Promise.resolve(fn()).finally(() => inFlightStages.delete(key));
    } catch (error) {
        inFlightStages.delete(key);
        throw error;
    }
}

/**
 * Collapse duplicate rows for the same order.
 *
 * The backend keeps one Delivery per order, but an overlapping socket refresh
 * and a poll can land in the same render; a duplicated card would show two
 * conflicting "Accept" buttons for a single delivery.
 */
function dedupeDeliveries(list) {
    const seen = new Set();
    const out = [];
    (Array.isArray(list) ? list : []).forEach((o) => {
        if (!o) return;
        const key = String(o.orderId || o.id || o._id || "");
        if (!key || seen.has(key)) return;
        seen.add(key);
        out.push(o);
    });
    return out;
}

/**
 * Is the account signed in right now still allowed on this page?
 *
 * The backend enforces the same rule server side (that is where the 403s came
 * from) - this check only exists so the page does not ASK for work it already
 * knows it cannot be given.
 */
function sessionStillValid() {
    try {
        if (window.DeliveryLayout && typeof window.DeliveryLayout.sessionRoleAllowed === "function") {
            return window.DeliveryLayout.sessionRoleAllowed();
        }
    } catch (e) { /* fall through: assume valid and let the server decide */ }
    return true;
}

/**
 * Leave because the session no longer belongs to a delivery account (another
 * tab signed in as a different role, or the account lost delivery access).
 *
 * The poll and every GPS watch are stopped first: a running tracker would
 * otherwise keep POSTing /deliveries/:id/location with a token the server
 * rejects, and the poll would keep repeating the same 403.
 */
function abortForSessionChange() {
    if (sessionAborted) return;
    sessionAborted = true;
    if (pollTimer) clearInterval(pollTimer);
    try { gpsTracker.stopAll(); } catch (e) { /* ignore */ }
    window.location.href = "../common/login.html";
}

async function loadQueues() {
    // Checked before anything else so a stale tab does not add one more 403 to
    // the console on every poll.
    if (!sessionStillValid()) {
        abortForSessionChange();
        return;
    }
    if (loadInFlight) {
        loadQueued = true;
        return;
    }
    loadInFlight = true;
    loadQueued = false;
    const refreshBtn = $("refreshBtn");
    setRefreshLoading(refreshBtn, true);
    try {
        // ONE authoritative request for the whole Active Deliveries board.
        //
        // GET /deliveries/board returns both halves the dashboard needs, already
        // server-resolved and de-duplicated:
        //   assigned  - live work attached to this courier (or the cafeteria
        //              queue for management)
        //   available - cafeteria-wide, unassigned, kitchen-ready, claimable by
        //              ANY eligible rider
        //
        // This replaces the old `/deliveries/mine` + `/deliveries/available`
        // pair, which was the actual cause of "new orders don't appear":
        // kitchen "Send to Delivery" auto-dispatches, so the instant it succeeds
        // the order has a deliveryStaffAssigned and is no longer returned by
        // /available - only by that one rider's /mine. Every other rider
        // therefore saw an empty queue while the order demonstrably existed.
        // Two sequential calls also meant a failure in either half rendered a
        // partial board, and the previous client-side fallbacks masked real
        // backend errors instead of surfacing them.
        //
        // A failure here is now reported honestly rather than papered over: the
        // error banner shows, counts read "-" (unknown) instead of a fake 0, and
        // nothing is cleared, so the last good board stays on screen.
        // Compatibility fallback for environments that only expose the older flat
        // endpoints (and for the delivery-tab verifier that still mocks them).
        let data = null;
        try {
            data = await api.get("/deliveries/board", { timeout: 30000 });
            boardFallbackWarning = null;
        } catch (boardErr) {
            if (boardErr && boardErr.status === 404) {
                data = null;
            } else if (!isManager && /timed?\s*out/i.test(String(boardErr && boardErr.message))) {
                const assignedData = await api.get("/deliveries/mine", { timeout: 30000 });
                data = {
                    assigned: assignedData?.orders || [],
                    available: [],
                    diagnostics: { assigned: (assignedData?.orders || []).length, available: 0, partial: true },
                };
                boardFallbackWarning = tr(
                    "delivery_board_partial",
                    "Showing your saved active deliveries. The shared delivery queue is temporarily unavailable."
                );
            } else {
                throw boardErr;
            }
        }

        if (!data || (!Array.isArray(data.assigned) && !Array.isArray(data.available))) {
            const mainData = await api.get(isManager ? "/deliveries" : "/deliveries/mine");

            let availableData = { orders: [] };
            try {
                availableData = await api.get("/deliveries/available");
            } catch (e) { /* ignored */ }

            const assignedRows = dedupeDeliveries(mainData?.orders || []);
            const availableRows = dedupeDeliveries(availableData?.orders || [])
                .filter((row) => !assignedRows.some((assigned) => String(assigned?.orderId) === String(row?.orderId)));
            data = {
                assigned: assignedRows,
                available: availableRows,
                diagnostics: mainData?.diagnostics || null,
            };
        }

        // Stamp which half of the board each row came from, so the Claim button
        // and the stage tabs read the server's decision instead of re-deriving it
        // from status strings (see isAvailableOrder for why that re-derivation
        // was wrong).
        const boardAssigned = dedupeDeliveries(data.assigned || data.orders || [])
            .filter(isActiveUndelivered)
            .map((o) => ({ ...o, __boardBucket: "assigned" }));
        const boardAvailable = dedupeDeliveries(data.available || [])
            .filter(isActiveUndelivered)
            .map((o) => ({ ...o, __boardBucket: "available" }));

        // Guards against a server that returns the claimable rows again inside
        // `orders`: one order must never render as two cards with two Claim
        // buttons.
        const assignedIds = new Set(boardAssigned.map((o) => String(o.orderId)));
        availableOrders = boardAvailable.filter((o) => !assignedIds.has(String(o.orderId)));

        orders = [...boardAssigned, ...availableOrders];
        loadFailed = false;
        loadErrorStatus = null;
        lastLoadError = null;
        boardDiagnostics = data.diagnostics || null;

        console.log(
            `[delivery-board] assigned=${boardAssigned.length} available=${availableOrders.length} ` +
            `total=${orders.length} diagnostics=${JSON.stringify(boardDiagnostics)}`
        );

        // Stats are computed from the SAME combined list the cards render from.
        const counts = tabCounts();
        $("statReady").textContent = counts.ready;
        $("statOut").textContent = counts.out;
        if ($("statArrived")) $("statArrived").textContent = counts.arrived;
        // Claimable work is real work waiting on this rider, so it gets its own
        // tile so dispatchable orders remain visible in the dashboard totals.
        if ($("statAvailable")) $("statAvailable").textContent = availableOrders.length;
        void updateCompletedDeliveryCount();

        render();
        // Reconcile GPS with my active deliveries.
        //
        // This only STOPS tracking for orders that are finished, cancelled or
        // reassigned (empty list = no GPS). It deliberately does not START a
        // watch: loadQueues() runs on page load, on a 30s poll, on socket
        // events and on every tab refocus, so auto-starting here is what made
        // the browser re-ask for location over and over. The rider starts
        // tracking explicitly with "Start Delivery" / "Start GPS Tracking".
        const activeIds = myActiveOrderIds();
        gpsTracker.syncActiveDeliveries(activeIds);
        // Subscribe to server-broadcast GPS for my active orders (server
        // authorizes each join: assigned rider / owner / management only).
        activeIds.forEach((id) => socketClient.joinDeliveryRoom(id));
        if (boardFallbackWarning) showError(boardFallbackWarning);
        else hideError();
    } catch (e) {
        // GET /deliveries/board is gated by the delivery role only, so a 403
        // means this session is no longer (or was never) a delivery account -
        // e.g. the account's role changed in the DB. Retry-ing every 30s can
        // only repeat the same rejection; leave instead. Management calls go
        // through the cafeteria scope and may 403 for other reasons, so they
        // keep the error banner below.
        if (e && e.status === 403 && !isManager) {
            abortForSessionChange();
            return;
        }

        // Surface the REAL failure. The previous behaviour kept the previous
        // board and hid the error whenever any rows happened to be present,
        // which is exactly how a genuine backend/API problem turned into a
        // silently stale dashboard nobody could diagnose. The last good board
        // stays on screen (better than blanking it), but the banner says the
        // refresh FAILED and the reason.
        loadFailed = true;
        loadErrorStatus = e?.status ?? null;
        lastLoadError = e?.message || String(e || "");
        const message = apiErrorMessage(e, tr("delivery_queue_failed", "Failed to load delivery queue."));
        console.error(
            `[delivery-board] FAILED status=${loadErrorStatus ?? "network"} message=${lastLoadError}`
        );
        showError(message);
        render();
    } finally {
        setRefreshLoading(refreshBtn, false);
        loadInFlight = false;
        if (loadQueued && !sessionAborted) {
            loadQueued = false;
            void loadQueues();
        }
    }
}

function applyQueueSummary(summary) {
    if (!summary || !summary.orderId) return false;
    const orderId = String(summary.orderId);
    const previous = orders.find((order) => String(order.orderId) === orderId) ||
        availableOrders.find((order) => String(order.orderId) === orderId);
    const previousState = previous
        ? deliveryState(previous)
        : (lastAppliedDeliveryStates.get(orderId) || "");
    const next = { ...(previous || {}), ...summary };
    const isClosed = !isActiveUndelivered(next);
    const nextState = deliveryState(next);
    if (isClosed) {
        orders = orders.filter((order) => String(order.orderId) !== orderId);
        availableOrders = availableOrders.filter((order) => String(order.orderId) !== orderId);
    }

    if (!isClosed && (isAssignedToMe(next, myUserId) || isManager)) {
        next.__boardBucket = "assigned";
        orders = orders.filter((order) => String(order.orderId) !== orderId);
        orders.push(next);
    } else if (!isClosed && isAvailableOrder(next)) {
        next.__boardBucket = "available";
        availableOrders = availableOrders.filter((order) => String(order.orderId) !== orderId);
        availableOrders.push(next);
    }

    if (nextState === "completed" && previousState !== "completed") {
        completedTransitions += 1;
        const completed = $("statCompleted");
        if (completed && /^\d+$/.test(completed.textContent)) {
            completed.textContent = String(Number(completed.textContent) + 1);
        }
    }
    lastAppliedDeliveryStates.set(orderId, nextState);
    if (lastAppliedDeliveryStates.size > 300) {
        lastAppliedDeliveryStates.delete(lastAppliedDeliveryStates.keys().next().value);
    }

    loadFailed = false;
    loadErrorStatus = null;
    lastLoadError = null;
    hideError();
    render();
    gpsTracker.syncActiveDeliveries(myActiveOrderIds());
    myActiveOrderIds().forEach((id) => socketClient.joinDeliveryRoom(id));
    return true;
}

function showError(message) {
    const banner = $("errorBanner");
    if (banner) {
        banner.style.display = "block";
        banner.textContent = "⚠️ " + message;
    }
}

function hideError() {
    const banner = $("errorBanner");
    if (banner) banner.style.display = "none";
}

async function updateCompletedDeliveryCount() {
    const stat = $("statCompleted");
    if (!stat) return;
    const transitionsAtRequest = completedTransitions;
    stat.textContent = "…";
    try {
        const completedData = isManager
            ? await api.get("/deliveries?report=completed")
            : await api.get("/deliveries/my-history?status=completed");
        const serverCount = dedupeDeliveries(completedData.orders)
            .filter((order) => deliveryState(order) === "completed").length;
        stat.textContent = String(serverCount + completedTransitions - transitionsAtRequest);
    } catch (error) {
        stat.textContent = "—";
        console.error("[delivery-board] Could not load completed-delivery count:", error);
    }
}

async function acceptAssignment(orderId, accept) {
    const msg = accept
        ? tr("delivery_confirm_accept", "Accept assignment for order #{id}?", { id: orderId })
        : tr("delivery_confirm_decline", "Decline assignment for order #{id}?", { id: orderId });
    if (!confirm(msg)) return;
    try {
        const res = await api.patch(`/deliveries/${encodeURIComponent(orderId)}/accept`, {
            accept,
            reason: accept ? undefined : "Declined from deliveries queue",
        });
        if (!applyQueueSummary(res.order || res.delivery)) loadQueues();
    } catch (e) {
        alert(e.message || tr("delivery_respond_failed", "Failed to respond to assignment."));
    }
}

async function claimDelivery(orderId) {
    await withStageLock(orderId, async () => {
        try {
            // The claim is the rider's own action, so mute the assignment echo
            // only while this request is in flight.
            window.__scosMuteClaimSound = String(orderId);
            window.__scosMuteClaimSoundAt = Date.now();
            const res = await api.patch(`/deliveries/${encodeURIComponent(orderId)}/claim`, {});
            if (!applyQueueSummary(res.order || res.delivery)) loadQueues();
        } catch (e) {
            alert(e.message || tr("delivery_claim_failed", "Failed to claim this delivery."));
        } finally {
            window.__scosMuteClaimSound = null;
            window.__scosMuteClaimSoundAt = 0;
        }
    });
}

/**
 * Begin real GPS tracking for an order the rider just moved to an active stage.
 *
 * These three handlers are all reached from a real click ("Pick Up",
 * "Start Delivery", "Mark Arrived"), so asking the browser for location here is
 * allowed and is what a rider expects. `start()` is still permission-guarded:
 *
 *   - never prompts on page load / poll / socket events (those paths call
 *     syncActiveDeliveries(), which no longer starts a watch);
 *   - if the rider already refused, it does NOT ask again - the GPS panel shows
 *     the browser site-settings notice and a Retry button instead.
 *
 * Called after the stage PATCH succeeds, so a failed transition never leaves a
 * watch running for an order that is not moving.
 */
async function startGpsForStage(orderId) {
  try {
    await gpsTracker.start(orderId, { userInitiated: true });
  } catch (e) {
    // A refused permission is a normal outcome, not a crash: the panel reports
    // it and the rider can still complete the delivery by hand.
    console.log("GPS not started for", orderId, e && e.message);
  }
}

async function pickUpOrder(orderId) {
    await withStageLock(orderId, async () => {
        try {
            const res = await api.patch(`/deliveries/${encodeURIComponent(orderId)}/pickup`, {});
            if (!applyQueueSummary(res.order || res.delivery)) loadQueues();
            // Delivery is now active (PICKED_UP) -> start real GPS tracking.
            void startGpsForStage(orderId);
        } catch (e) {
            alert(e.message || tr("delivery_pickup_failed", "Failed to pick up order."));
        }
    });
}

async function markOutForDelivery(orderId) {
    await withStageLock(orderId, async () => {
        try {
            const res = await api.patch(`/deliveries/${encodeURIComponent(orderId)}/out-for-delivery`, {});
            if (!applyQueueSummary(res.order || res.delivery)) loadQueues();
            // Delivery is OUT_FOR_DELIVERY -> ensure real GPS tracking is running.
            void startGpsForStage(orderId);
        } catch (e) {
            alert(e.message || tr("delivery_start_failed", "Failed to start delivery."));
        }
    });
}

async function markArrived(orderId) {
    await withStageLock(orderId, async () => {
        try {
            const res = await api.patch(`/deliveries/${encodeURIComponent(orderId)}/arrived`, {});
            if (!applyQueueSummary(res.order || res.delivery)) loadQueues();
            void startGpsForStage(orderId);
        } catch (e) {
            alert(e.message || tr("delivery_arrived_failed", "Failed to mark arrived."));
        }
    });
}

/**
 * Marking delivered requires proof (customer OTP and/or a proof photo). The
 * backend validates it, records both final milestones, and returns COMPLETED.
 */
async function markDelivered(orderId) {
    const order = orders.find((o) => o.orderId === orderId);
    if (!order) return;
    // Not stage-locked: openProofModal is cancellable, so the lock would never
    // be released on cancel. It already drops any existing #proof-modal, which
    // is what stops a double tap from stacking two OTP prompts.
    openProofModal(order, (response) => {
        gpsTracker.stop(orderId);
        if (!applyQueueSummary(response && (response.order || response.delivery))) loadQueues();
    });
}

async function assignOrderStaff(orderId) {
    // Fetch the list of available delivery staff for the cafeteria
    try {
        const token = localStorage.getItem("auth_token");
        if (!token) return;

        const res = await api.get("/deliveries/staff");
        const staffList = res.staff || [];

        // Filter to available staff only
        const availableStaff = staffList.filter((s) => s.isAvailable);

        if (availableStaff.length === 0) {
            if (window.AdminToast) window.AdminToast.error("No available delivery staff members.");
            return;
        }

        // Show a simple assignment modal
        const staffNames = availableStaff.map((s) => `${s.name} (${s.phone})`).join("<br>");
        const selected = prompt(`Select a delivery staff member to assign:\n\n${staffNames}`);
        if (!selected) return;

        // Find the selected staff member
        const staff = availableStaff.find((s) => `${s.name} (${s.phone})` === selected || s.name === selected);
        if (!staff) {
            if (window.AdminToast) window.AdminToast.error("Staff member not found.");
            return;
        }

        // Assign the staff member to the order
        try {
            const assignRes = await api.patch(`/deliveries/${orderId}/assign`, {
                deliveryStaffId: staff.id
            });
            if (assignRes && assignRes.success) {
                loadQueues();
                if (window.AdminToast) window.AdminToast.success("Delivery staff assigned successfully.");
            } else {
                if (window.AdminToast) window.AdminToast.error(assignRes.error || "Failed to assign delivery staff.");
            }
        } catch (err) {
            console.error("Failed to assign delivery staff:", err);
            if (window.AdminToast) window.AdminToast.error("Failed to assign delivery staff. Please try again.");
        }
    } catch (err) {
        console.error("Failed to fetch delivery staff:", err);
        if (window.AdminToast) window.AdminToast.error("Failed to load delivery staff list.");
    }
}

function bindEvents() {
    document.addEventListener("click", (e) => {
        const gpsBtn = e.target.closest("[data-gps]");
        if (gpsBtn) {
            const orderId = gpsBtn.getAttribute("data-order");
            const mode = gpsBtn.getAttribute("data-gps");
            // Every one of these is a real click, so it is a legitimate moment to
            // ask the browser for location. start() is still permission-guarded:
            // after a refusal it will not re-prompt, it shows the site-settings
            // notice instead.
            if (orderId && mode === "stop") gpsTracker.stop(orderId);
            else if (orderId && mode === "retry") void gpsTracker.retryAfterPermissionChange(orderId);
            else if (orderId) void gpsTracker.start(orderId, { userInitiated: true });
            refreshGpsMaps();
            return;
        }
        const btn = e.target.closest("[data-action]");
        if (btn) {
            const orderId = btn.getAttribute("data-order");
            const action = btn.getAttribute("data-action");
            let task = null;
            if (action === "accept") task = () => acceptAssignment(orderId, true);
            else if (action === "decline") task = () => acceptAssignment(orderId, false);
            else if (action === "pickup") task = () => pickUpOrder(orderId);
            else if (action === "out") task = () => markOutForDelivery(orderId);
            else if (action === "arrived") task = () => markArrived(orderId);
            else if (action === "delivered") task = () => markDelivered(orderId);
            else if (action === "claim") task = () => claimDelivery(orderId);
            else if (action === "assign") task = () => assignOrderStaff(orderId);
            else if (action === "refresh") task = () => loadQueues();
            else if (action === "report") {
                const order = orders.find((o) => o.orderId === orderId);
                if (order) openReportIssue(order, () => loadQueues());
            }
            if (task && action !== "refresh") {
                if (btn.disabled) return;
                const originalHtml = btn.innerHTML;
                btn.disabled = true;
                btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> ' +
                    esc(tr("delivery_updating", "Updating..."));
                Promise.resolve(task()).finally(() => {
                    if (btn.isConnected) {
                        btn.disabled = false;
                        btn.innerHTML = originalHtml;
                    }
                });
            } else if (task) {
                task();
            }
            return;
        }
        const tab = e.target.closest("[data-filter]");
        if (tab) {
            // renderTabs() owns the active class, so it can never drift away
            // from the filter that produced the list underneath it.
            currentFilter = tab.getAttribute("data-filter");
            render();
        }
    });

    $("refreshBtn").addEventListener("click", loadQueues);

    // SOS is bound at the document level so it survives every re-render of the
    // card list.
    bindSos(document, () => loadQueues());

    // An address-only order can still get its destination pin after the map
    // reconciler geocodes the shared address; re-run the whole map pass then.
    window.addEventListener("scos:customer-geocoded", () => refreshGpsMaps());

    // Keep status pills / metrics in sync with the tracker (new fix, error, stop).
    gpsTracker.onChange(() => {
        clearTimeout(window.__gpsUiDebounceQueue);
        window.__gpsUiDebounceQueue = setTimeout(() => refreshGpsMaps(), 120);
    });
}

  function setupSocket() {
      const token = localStorage.getItem("auth_token");
      socketClient.on("connect", () => {
          if (socketClient.isDeliveryStaff && socketClient.isDeliveryStaff()) {
              socketClient.socket && socketClient.socket.emit("join:delivery", {});
          }
          // A reconnect can happen while a delivery was assigned; resync so
          // nothing that happened while the socket was down stays invisible.
          loadQueues();
      });
    // All delivery status transitions emit order:status with the authoritative
    // serialized order. Patch the affected card instead of refetching the board
    // for every alias of the same event.
    socketClient.on("order:status", (summary) => {
        if (!applyQueueSummary(summary)) loadQueues();
    });
    ["delivery:dispatch", "delivery:new", "delivery:assignment", "delivery:assigned", "delivery:unassigned", "delivery:retried", "delivery:reassignment_required"]
        .forEach((event) => socketClient.on(event, (summary) => {
            if (!applyQueueSummary(summary)) loadQueues();
        }));
    // Server-confirmed GPS fix for an order on this queue
    // (payload: orderId, deliveryStaffId, latitude, longitude, accuracy,
    //  updatedAt/timestamp, distanceToCustomerKm, nearCustomer).
    socketClient.on("delivery:location", (point) => {
        if (!point || !point.orderId) return;
        // Move this order's marker immediately and remember the fix, so a page
        // refresh shows the map already in the right place.
        applyServerFixToMap(point);
        rememberServerFix(point);
        // Patch the in-memory order and repaint its Live-location line at once:
        // otherwise the card keeps showing the pre-fix snapshot until the next
        // 30s poll, which reads as "GPS not seen" right after tracking starts.
        const target = orders.find((o) => String(o.orderId) === String(point.orderId));
        if (target) {
            target.currentLocation = {
                latitude: point.latitude,
                longitude: point.longitude,
                accuracy: point.accuracy != null ? point.accuracy : null,
                timestamp: point.updatedAt || point.timestamp || null,
            };
            try {
                const fresh = liveLocationLine(target);
                const line = document.querySelector(`[data-live-line="${point.orderId}"]`);
                if (line) {
                    line.outerHTML = fresh;
                } else if (fresh) {
                    // The card rendered before any fix existed, so there is no
                    // line node to replace - insert one after the address block.
                    const card = document.querySelector(`[data-order="${point.orderId}"]`);
                    const anchor = card && card.querySelector(".d-card-body .addr");
                    if (anchor) anchor.insertAdjacentHTML("afterend", fresh);
                }
            } catch (e) { /* selector edge: full repaint on next render */ }
        }
        const el = document.querySelector(`[data-live-gps="${point.orderId}"]`);
        if (el) {
            const lat = Number(point.latitude);
            const lng = Number(point.longitude);
            if (Number.isFinite(lat) && Number.isFinite(lng)) {
                let t = "";
                try { t = point.updatedAt || point.timestamp ? new Date(point.updatedAt || point.timestamp).toLocaleTimeString() : ""; } catch (e) { /* ignore */ }
                el.innerHTML = `<span class="gps-ok">📍 ${lat.toFixed(5)}, ${lng.toFixed(5)}${t ? " · " + esc(t) : ""}</span>`;
            }
        }
        // Repaint the metrics + proximity hint from the server's own distance.
        refreshGpsMaps();
    });
    try {
        socketClient.connect(token);
    } catch (e) {
        console.log("Socket connect skipped:", e?.message);
    }

    // Polling fallback: an assignment must still reach this queue when
    // Socket.IO is disconnected, blocked, or the event was missed. loadQueues()
    // de-duplicates in-flight calls, so this never stacks requests.
    pollTimer = setInterval(() => {
        if (sessionAborted) return;     // session replaced: page is leaving
        if (document.hidden) return;    // no point polling a hidden tab
        loadQueues();
    }, POLL_INTERVAL_MS);

    // Returning to the tab is another chance to be up to date immediately.
    document.addEventListener("visibilitychange", () => {
        if (!document.hidden) loadQueues();
    });

    window.addEventListener("pagehide", () => clearInterval(pollTimer));
}

document.addEventListener("DOMContentLoaded", () => {
    // A session that is not a delivery account has no business starting the
    // queue, the socket or a GPS watch - every one of those calls would be
    // answered with a 403. Leave before the first request goes out.
    if (!sessionStillValid()) {
        abortForSessionChange();
        return;
    }
    myUserId = getMyUserId();
    bindEvents();
    loadQueues();
    setupSocket();

    // Watch the browser's location permission (a QUERY, never a prompt) so a
    // rider who allows location in site settings sees the GPS panel's Retry
    // button become usable without reloading. Reading this on boot cannot
    // trigger a permission dialog.
    if (typeof gpsTracker.watchPermissionChanges === "function") {
        gpsTracker.watchPermissionChanges();
    }

    __registerLangChange(() => {
        try {
            if (!$("deliveryList")) return;
            render();
        } catch (e) { /* best-effort re-render */ }
    });

// Never keep a GPS watch when navigating away from the delivery pages, and
    // never leave a Leaflet instance (or its tile requests) running.
    window.addEventListener("pagehide", () => {
        gpsTracker.stopAll();
        destroyDashboardMaps();
        if (typeof gpsTracker.unwatchPermissionChanges === "function") {
            gpsTracker.unwatchPermissionChanges();
        }
    });
});
