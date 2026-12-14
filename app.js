let isApiOnline = false;
let activeSeason = null, selectedSeason = null, availableSeasons = [];
const eventRevisions = new WeakMap();

const storageConfig = window.TEAMSIGNUPS_CONFIG || {};
const googleScriptUrl = typeof storageConfig.googleScriptUrl === "string" ? storageConfig.googleScriptUrl.trim() : "";
const useSupabase = storageConfig.storageProvider === "supabase";
const storageLabel = useSupabase ? "Supabase" : (googleScriptUrl ? "Google Sheets" : "server storage");

let spinnerStartTime = 0;
const MIN_SPINNER_TIME = 3000; // 2 seconds

let adminSortable = null;

function initAdminDragAndDrop() {
    const adminContainer = document.getElementById("admin-event-list");
    if (!adminContainer) return;

    // If we re-render, destroy the old sortable instance
    if (adminSortable) {
        adminSortable.destroy();
        adminSortable = null;
    }

    adminSortable = new Sortable(adminContainer, {
        animation: 150,
        handle: ".drag-handle",
        draggable: ".event-item",
        ghostClass: "drag-ghost",

        onEnd: async () => {
            const orderedIds = Array.from(
                adminContainer.querySelectorAll(".event-item")
            ).map(el => el.dataset.eventId);

            const events = await loadEvents();
            const byId = new Map(events.map(e => [String(e.id), e]));

            // Assign order based on current DOM order
            orderedIds.forEach((id, idx) => {
                const e = byId.get(String(id));
                if (e) e.order = idx;
            });

            await saveEvents(events);

            // Optional: re-render to ensure order is consistent everywhere
            await renderAdminPage();
        }
    });
}


function showLoading(message = "Updating…") {
    const overlay = document.getElementById("loadingOverlay");
    if (!overlay) return;

    spinnerStartTime = Date.now();

    const text = overlay.querySelector(".loading-text");
    if (text) text.textContent = message;

    overlay.classList.remove("hidden");
}

async function hideLoading() {
    const overlay = document.getElementById("loadingOverlay");
    if (!overlay) return;

    const elapsed = Date.now() - spinnerStartTime;
    const remaining = MIN_SPINNER_TIME - elapsed;

    if (remaining > 0) {
        await new Promise(resolve => setTimeout(resolve, remaining));
    }

    overlay.classList.add("hidden");
}

function nextPaint() {
    // Use a micro-delay so the browser can render the overlay before long network calls.
    return new Promise((resolve) => setTimeout(resolve, 0));
}

function uid() {
    return Math.random().toString(36).slice(2, 10);
}

function setSyncStatus(message, type = "info") {
    const banner = document.getElementById("sync-status");
    if (!banner) return;
    banner.textContent = message;
    banner.dataset.type = type;
}

function setActionStatus(message, type = "info") {
    const banner = document.getElementById("action-status");
    if (!banner) return;

    if (!message) {
        banner.hidden = true;
        banner.textContent = "";
        banner.dataset.type = "info";
        return;
    }

    banner.hidden = false;
    banner.textContent = message;
    banner.dataset.type = type;
}

function showOfflineMessage(container) {
    if (!container) return;
    container.innerHTML = `
    <p class="empty">
      Shared storage is offline. Please refresh the page and try again.
    </p>
  `;
}

function handleApiOffline() {
    isApiOnline = false;
    setSyncStatus(`Shared storage offline (${storageLabel}). Events are not shared.`, "error");
}

function ensureOnline() {
    if (!isApiOnline) {
        throw new Error("Storage offline");
    }
}

function buildEventsEndpoint() {
    if (!googleScriptUrl) return "/api/events";
    return googleScriptUrl;
}

function setupStorageDiagnostics() {
    const endpointNode = document.getElementById("storage-endpoint");
    if (endpointNode) {
        endpointNode.textContent = `Endpoint: ${buildEventsEndpoint()}`;
    }

    const verifyButton = document.getElementById("verify-storage");
    if (!verifyButton) return;

    verifyButton.addEventListener("click", async () => {
        verifyButton.disabled = true;
        setActionStatus("Checking shared storage connection...", "info");

        try {
            const events = await loadEvents();
            isApiOnline = true;
            setSyncStatus(`Shared storage connected (${storageLabel}).`, "ok");
            setActionStatus(`Connection OK. Loaded ${events.length} event(s).`, "ok");

            if (document.body.dataset.page === "create") {
                await renderAdminPage();
            } else {
                await renderPublicSignupPage();
            }
        } catch (error) {
            handleApiOffline();
            setActionStatus(
                `Connection failed. Verify the Apps Script deployment uses /exec and public access. ${error instanceof Error ? error.message : ""}`,
                "error"
            );
        } finally {
            verifyButton.disabled = false;
            hideLoading();
        }
    });
}

async function loadEvents() {
    if (useSupabase) {
        const response = await supabaseRpc("get_admin_events", {});
        const payload = await response.json();
        if (!response.ok) throw new Error(payload.message || "Unable to load events");
        if (!payload || !Array.isArray(payload.events) || !Array.isArray(payload.seasons) || !payload.revision) throw new Error("Season database migration required");
        activeSeason = payload.season;
        availableSeasons = payload.seasons;
        eventRevisions.set(payload.events, payload.revision);
        if (!selectedSeason || !availableSeasons.includes(selectedSeason)) selectedSeason = activeSeason;
        return payload.events;
    }

    const response = await fetch(buildEventsEndpoint(), {
        cache: "no-store",
        method: "GET"
    });

    if (!response.ok) throw new Error(`Unable to load events (${response.status})`);

    const text = await response.text();
    const payload = JSON.parse(text);
    return Array.isArray(payload.events) ? payload.events : [];
}

function supabaseSession() {
    try { return JSON.parse(sessionStorage.getItem("teamsignupsSupabaseSession") || "null"); }
    catch { return null; }
}

function supabaseRpc(functionName, body) {
    const session = supabaseSession();
    return fetch(`${storageConfig.supabaseUrl}/rest/v1/rpc/${functionName}`, {
        method: "POST",
        headers: {
            apikey: storageConfig.supabaseAnonKey,
            Authorization: `Bearer ${session?.access_token || storageConfig.supabaseAnonKey}`,
            "Content-Type": "application/json"
        },
        body: JSON.stringify(body)
    });
}


function openEditEventDialog(eventObj) {
    const dialog = document.getElementById("editEventDialog");
    const form = document.getElementById("editEventForm");
    const slotsWrap = document.getElementById("editSlotsWrap");

    form.eventId.value = eventObj.id;
    form.title.value = eventObj.title || "";
    form.date.value = eventObj.date || "";
    form.description.value = eventObj.description || "";

    // Build editable slot rows
    slotsWrap.innerHTML = "";
    (eventObj.slots || []).forEach((slot) => {
        const claimed = (slot.claimedBy || []).length;
        const row = document.createElement("div");
        row.className = "edit-slot-row";
        row.dataset.slotId = slot.id;

        const min = claimed; // cannot go below existing signups

        row.innerHTML = `
      <div>
        <label>
          Slot name
          <input class="slot-name" value="${slot.name ?? ""}" required />
        </label>
        <small>${claimed} already signed up</small>
      </div>

      <label>
        Needed
        <input class="slot-count" type="number" min="${min}" step="1" value="${slot.count ?? 1}" required />
      </label>

      <button type="button"
              class="danger small remove-slot"
              ${claimed > 0 ? "disabled title='Cannot remove a slot with signups'" : ""}>
        Remove
      </button>
    `;

        row.querySelector(".remove-slot").addEventListener("click", () => {
            if (claimed > 0) return;
            row.remove();
        });

        slotsWrap.appendChild(row);
    });

    dialog.showModal();
}

async function saveEditedEventFromDialog() {
    const dialog = document.getElementById("editEventDialog");
    const form = document.getElementById("editEventForm");
    const slotsWrap = document.getElementById("editSlotsWrap");

    const eventId = String(form.eventId.value);
    const title = String(form.title.value || "").trim();
    const date = String(form.date.value || "").trim();
    const description = String(form.description.value || "").trim();

    const events = await loadEvents();
    const idx = events.findIndex(e => String(e.id) === eventId);
    if (idx === -1) throw new Error("Event not found");

    const existingEvent = events[idx];
    const existingSlots = existingEvent.slots || [];
    const bySlotId = new Map(existingSlots.map(s => [String(s.id), s]));

    // Build new slots array from dialog rows
    const rows = Array.from(slotsWrap.querySelectorAll(".edit-slot-row"));
    const updatedSlots = rows.map((row) => {
        const slotId = String(row.dataset.slotId);
        const name = String(row.querySelector(".slot-name")?.value || "").trim();
        const count = Number.parseInt(String(row.querySelector(".slot-count")?.value || "1"), 10);

        const prev = bySlotId.get(slotId);

        // Preserve claimedBy for existing slots; new slots start empty
        const claimedBy = prev?.claimedBy || [];
        const min = claimedBy.length;

        return {
            id: prev?.id || slotId,
            name,
            count: Math.max(count, min), // enforce safety rule
            claimedBy
        };
    });

    // Update event fields
    existingEvent.title = title;
    existingEvent.date = date;
    existingEvent.description = description;
    existingEvent.slots = updatedSlots;

    await saveEvents(events);
    dialog.close();

    await renderAdminPage();
    if (typeof renderPublicSignupPage === "function") {
        await renderPublicSignupPage();
    }
}

async function saveEvents(events) {
    if (useSupabase) {
        const response = await supabaseRpc("save_season_events", { p_events: events, p_revision: eventRevisions.get(events) });
        if (!response.ok) {
            const payload = await response.json().catch(() => ({}));
            throw new Error(payload.message || "Unable to save events");
        }
        return;
    }

    const payload = JSON.stringify({ events });

    const request = googleScriptUrl
        ? {
            method: "POST",
            // Use a CORS-simple content type to avoid browser preflight OPTIONS
            // requests, which Google Apps Script web apps do not handle reliably.
            headers: { "Content-Type": "text/plain;charset=utf-8" },
            body: payload
        }
        : {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: payload
        };

    const response = await fetch(buildEventsEndpoint(), request);

    if (!response.ok) throw new Error("Unable to save events");
}

function formatDate(rawDate) {
    if (!rawDate) return "Date to be announced";
    const date = new Date(`${rawDate}T00:00:00`);
    return date.toLocaleDateString(undefined, {
        month: "short",
        day: "numeric",
        year: "numeric"
    });
}

function publicDisplayName(firstName, lastName) {
    const initial = (firstName || "").trim().charAt(0).toUpperCase();
    const safeLastName = (lastName || "").trim();
    if (!initial && !safeLastName) return "Anonymous";
    return `${initial}. ${safeLastName}`.trim();
}

function createSlotInput(slotInputs, slotTemplate, defaultName = "", defaultCount = 1) {
    const fragment = slotTemplate.content.cloneNode(true);
    const row = fragment.querySelector(".slot-row");
    const label = row.querySelector(".slot-label");
    const count = row.querySelector(".slot-count");
    const remove = row.querySelector(".remove-slot");

    label.value = defaultName;
    count.value = defaultCount;
    remove.addEventListener("click", () => row.remove());

    slotInputs.appendChild(row);
}

async function claimSlot(eventId, slotId, payload) {
    showLoading("Saving signup...");
    await nextPaint();

    try {
        ensureOnline();

        const events = await loadEvents();
        const event = events.find((item) => item.id === eventId);
        if (!event) return;

        const slot = event.slots.find((item) => item.id === slotId);
        if (!slot || slot.claimedBy.length >= slot.count) return;

        slot.claimedBy.push({
            id: uid(),
            firstName: payload.firstName.trim(),
            lastName: payload.lastName.trim(),
            email: payload.email.trim(),
            phone: payload.phone.trim(),
            notes: payload.notes.trim(),
            publicName: publicDisplayName(payload.firstName, payload.lastName)
        });

        await saveEvents(events);
        setActionStatus("Thanks for volunteering! Your signup was saved.", "ok");
    } finally {
        await renderPublicSignupPage();
        await hideLoading();
    }
}


async function removeEvent(eventId) {
    showLoading("Removing event...");
    await nextPaint();

    try {
        ensureOnline();

        const events = await loadEvents();
        const updated = events.filter((event) => event.id !== eventId);
        eventRevisions.set(updated, eventRevisions.get(events));
        await saveEvents(updated);
        setActionStatus("Event removed.", "info");
    } finally {
        hideLoading();
    }
}


async function removeSignup(eventId, slotId, personId) {
    showLoading("Removing signup...");
    await nextPaint();

    try {
        ensureOnline();

        const events = await loadEvents();
        const event = events.find((item) => item.id === eventId);
        if (!event) return;

        const slot = (event.slots || []).find((item) => item.id === slotId);
        if (!slot) return;

        slot.claimedBy = (slot.claimedBy || []).filter((person) => person.id !== personId);

        await saveEvents(events);
        setActionStatus("Signup removed.", "info");
    } finally {
        await renderAdminPage();
        await hideLoading();
    }
}



async function renderPublicSignupPage() {
    const container = document.getElementById("public-event-list");
    if (!container) return;

    if (!isApiOnline) {
        showOfflineMessage(container);
        return;
    }

    let events = await loadEvents();

    // Backfill order for older events (first run only)
    if (events.some(e => e.order == null)) {
        events
            .sort((a, b) => String(a.date || "").localeCompare(String(b.date || "")))
            .forEach((e, i) => (e.order = i));
        await saveEvents(events);
    }

    // Use saved custom order
    events = events.sort((a, b) => Number(a.order) - Number(b.order));

    container.innerHTML = "";

    if (!events.length) {
        container.innerHTML = `<p class="empty">No events available yet.</p>`;
        return;
    }

    // ... keep the rest of your existing forEach rendering exactly as-is

    events.forEach((event) => {
        const wrapper = document.createElement("article");
        wrapper.className = "event";

        wrapper.innerHTML = `
      <h3>${event.title}</h3>
      <div class="event-meta">Teams due by ${formatDate(event.date)}</div>
      <p>${event.description || "No description provided."}</p>
      <div class="slots-wrap"></div>
    `;

        const slotsWrap = wrapper.querySelector(".slots-wrap");

        event.slots.forEach((slot) => {
            const remaining = slot.count - slot.claimedBy.length;
            const volunteerList = slot.claimedBy.map((person) => person.publicName).join(", ");

            const slotNode = document.createElement("div");
            slotNode.className = "slot";
            slotNode.innerHTML = `
        <div>
          <strong>${slot.name}</strong><br />
          <small>${slot.claimedBy.length}/${slot.count} filled</small>
          ${volunteerList ? `<p class="signed-up-list">Signed up: ${volunteerList}</p>` : ""}
        </div>
        <form class="signup-form" data-event-id="${event.id}" data-slot-id="${slot.id}">
          <div class="fields-grid">
            <input name="firstName" placeholder="First name" ${remaining <= 0 ? "disabled" : "required"} />
            <input name="lastName" placeholder="Last name" ${remaining <= 0 ? "disabled" : "required"} />
            <input name="email" type="email" placeholder="Email" ${remaining <= 0 ? "disabled" : "required"} />
            <input name="phone" placeholder="Phone" ${remaining <= 0 ? "disabled" : "required"} />
            <input name="notes" placeholder="Any notes (optional)" ${remaining <= 0 ? "disabled" : ""} />
          </div>
          <button ${remaining <= 0 ? "disabled" : ""}>${remaining <= 0 ? "Full" : "Sign up"}</button>
        </form>
      `;

            slotNode.querySelector("form").addEventListener("submit", async (e) => {
                e.preventDefault();
                setActionStatus("");

                try {
                    const formData = new FormData(e.currentTarget);
                    await claimSlot(event.id, slot.id, {
                        firstName: String(formData.get("firstName") || ""),
                        lastName: String(formData.get("lastName") || ""),
                        email: String(formData.get("email") || ""),
                        phone: String(formData.get("phone") || ""),
                        notes: String(formData.get("notes") || "")
                    });
                    
                } catch {
                    handleApiOffline();
                    setActionStatus("Could not save signup because shared storage is offline.", "error");
                    showOfflineMessage(container);
                }
            });

            slotsWrap.appendChild(slotNode);
        });

        container.appendChild(wrapper);
    });
}

async function renderAdminPage() {
    const adminContainer = document.getElementById("admin-event-list");
    if (!adminContainer) return;

    if (!isApiOnline) {
        showOfflineMessage(adminContainer);
        return;
    }

    let events = await loadEvents();

    updateSeasonControls();
    events = events.filter(e => e.season === selectedSeason);
    // Display missing order without writing historical data.
    if (events.some(e => e.order == null)) {
        events
            .sort((a, b) => String(a.date || "").localeCompare(String(b.date || "")))
            .forEach((e, i) => (e.order = i));
    }

    // Now render by saved order
    events = events.sort((a, b) => Number(a.order) - Number(b.order));


    if (adminSortable) { adminSortable.destroy(); adminSortable = null; }
    adminContainer.innerHTML = "";

    if (!events.length) {
        adminContainer.innerHTML = `<p class="empty">No events yet. Create one to get started.</p>`;
        return;
    }

    events.forEach((event) => {
        const wrapper = document.createElement("article");
        wrapper.className = "event event-item";
        wrapper.dataset.eventId = event.id;

        const slotsHtml = event.slots
            .map((slot) => {
                const rows = slot.claimedBy
                    .map(
                        (person) => `
              <tr>
                <td>${person.publicName}</td>
                <td>${person.firstName} ${person.lastName}</td>
                <td>${person.email}</td>
                <td>${person.phone}</td>
                <td>${person.shirtSize || "-"}</td>
                <td>${person.handbookAccess || "N"}</td>
                <td>${person.notes || "-"}</td>
                <td>
                  <button type="button"
                          class="danger small remove-signup"
                          data-event-id="${event.id}"
                          data-slot-id="${slot.id}"
                          data-person-id="${person.id}">
                    Remove
                  </button>
                </td>
              </tr>
            `
                    )
                    .join("");

                return `
          <div class="admin-slot">
            <h4>${slot.name} <small>(${slot.claimedBy.length}/${slot.count})</small></h4>
            ${slot.claimedBy.length
                        ? `<div class="table-wrap"><table>
                    <thead>
                      <tr>
                        <th>Public name</th>
                        <th>Full name</th>
                        <th>Email</th>
                        <th>Phone</th>
                        <th>Shirt size</th>
                        <th>Soccer Handbook</th>
                        <th>Notes</th>
                        <th>Action</th>
                      </tr>
                    </thead>
                    <tbody>${rows}</tbody>
                  </table></div>`
                        : `<p class="empty">No signups yet.</p>`
                    }
          </div>
        `;
            })
            .join("");

        wrapper.innerHTML = `
  <div class="event-head">
    <span class="drag-handle" title="Drag to reorder" aria-label="Drag to reorder">☰</span>
    <h3>${event.title}</h3>

    <div class="event-actions">
      <button type="button" class="small edit-event" data-event-id="${event.id}">
        Edit
      </button>

      <button type="button" class="danger remove-event" data-event-id="${event.id}">
        Remove event
      </button>
    </div>
  </div>

  <div class="event-meta">${formatDate(event.date)}</div>
  <p>${event.description || "No description provided."}</p>
  ${slotsHtml}
`;

        wrapper.querySelector(".remove-event")?.addEventListener("click", async () => {
            const shouldRemove = window.confirm("Remove this event and all signups?");
            if (!shouldRemove) return;

            try {
                await removeEvent(event.id);
                await renderAdminPage();
            } catch {
                handleApiOffline();
                showOfflineMessage(adminContainer);
            }
        });

        wrapper.querySelector(".edit-event")?.addEventListener("click", async () => {
            try {
                const events = await loadEvents();
                const fresh = events.find(e => String(e.id) === String(event.id));
                if (!fresh) return;
                openEditEventDialog(fresh);
            } catch (err) {
                console.error("Open edit dialog failed:", err);
                handleApiOffline();
                showOfflineMessage(adminContainer);
            }
        });

        wrapper.querySelectorAll(".remove-signup").forEach((button) => {
            button.addEventListener("click", async () => {
                const eventId = button.dataset.eventId;
                const slotId = button.dataset.slotId;
                const personId = button.dataset.personId;

                const shouldRemove = window.confirm("Remove this signup?");
                if (!shouldRemove) return;

                try {
                    await removeSignup(eventId, slotId, personId);
                    
                } catch {
                    handleApiOffline();
                    showOfflineMessage(adminContainer);
                }
            });
        });

        adminContainer.appendChild(wrapper);
    });
    if (selectedSeason === activeSeason) initAdminDragAndDrop();
    else {
        if (adminSortable) { adminSortable.destroy(); adminSortable = null; }
        adminContainer.querySelectorAll("button, .drag-handle").forEach(el => { el.style.display = "none"; el.disabled = true; });
    }
}

function initCreatePage() {
    const eventForm = document.getElementById("event-form");
    const slotInputs = document.getElementById("slot-inputs");
    const slotTemplate = document.getElementById("slot-template");
    const addSlotButton = document.getElementById("add-slot");

    if (!eventForm || !slotInputs || !slotTemplate || !addSlotButton) return;

    addSlotButton.addEventListener("click", () => createSlotInput(slotInputs, slotTemplate));

    eventForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        setActionStatus("");

        const title = document.getElementById("event-title").value.trim();
        const description = document.getElementById("event-description").value.trim();
        const date = document.getElementById("event-date").value;

        const slots = Array.from(slotInputs.querySelectorAll(".slot-row"))
            .map((row) => {
                const name = row.querySelector(".slot-label").value.trim();
                const count = Number.parseInt(row.querySelector(".slot-count").value, 10);
                return { id: uid(), name, count, claimedBy: [] };
            })
            .filter((slot) => slot.name && slot.count > 0);

        if (!title || !slots.length || selectedSeason !== activeSeason) return;

        showLoading("Creating event...");
        try {
            await nextPaint();      // ok to keep
            ensureOnline();         // if this throws, finally still runs

            const events = await loadEvents();

            // NEW: assign a stable order so drag/drop can persist
            const nextOrder =
                events.reduce((max, e) => Math.max(max, Number(e.order ?? -1)), -1) + 1;

            events.push({ id: crypto.randomUUID(), title, description, date, slots, order: nextOrder, season: activeSeason });

            await saveEvents(events);

            eventForm.reset();
            slotInputs.innerHTML = "";
            createSlotInput(slotInputs, slotTemplate, "Head Coach", 3);
            createSlotInput(slotInputs, slotTemplate, "Assistant Coach", 6);

            setActionStatus("Event created and shared successfully.", "ok");

            await renderAdminPage(); // if this throws, spinner still clears
        } catch (err) {
            console.error("Create event failed:", err);
            handleApiOffline();
            setActionStatus(
                "Could not create event because shared storage is offline. Reconnect Google Sheets and redeploy the Apps Script web app.",
                "error"
            );
            showOfflineMessage(document.getElementById("admin-event-list"));
        } finally {
            hideLoading(); // ✅ ALWAYS clears spinner
        }
    });

    createSlotInput(slotInputs, slotTemplate, "Head Coach", 3);
    createSlotInput(slotInputs, slotTemplate, "Assistant Coach", 6);
}

function initEditEventModal() {
    const dialog = document.getElementById("editEventDialog");
    const form = document.getElementById("editEventForm");
    const cancelBtn = document.getElementById("editCancelBtn");
    const addSlotBtn = document.getElementById("editAddSlotBtn");
    const slotsWrap = document.getElementById("editSlotsWrap");

    if (!dialog || !form || !cancelBtn) return;

    // Wire "Add slot" button (once)
    if (addSlotBtn && slotsWrap) {
        addSlotBtn.addEventListener("click", () => {
            const row = document.createElement("div");
            row.className = "edit-slot-row";
            row.dataset.slotId = uid(); // new slot id

            row.innerHTML = `
      <div>
        <label>
          Slot name
          <input class="slot-name" value="" placeholder="e.g., Head Coach" required />
        </label>
        <small>0 already signed up</small>
      </div>

      <label>
        Needed
        <input class="slot-count" type="number" min="1" step="1" value="1" required />
      </label>

      <button type="button" class="danger small remove-slot">Remove</button>
    `;

            row.querySelector(".remove-slot").addEventListener("click", () => row.remove());
            slotsWrap.appendChild(row);
        });
    }

    cancelBtn.addEventListener("click", () => dialog.close());

    form.addEventListener("submit", async (e) => {
        e.preventDefault();

        showLoading("Saving changes...");
        try {
            await nextPaint();
            ensureOnline();
            await saveEditedEventFromDialog();
            setActionStatus("Event updated successfully.", "ok");
        } catch (err) {
            console.error("Edit event failed:", err);
            handleApiOffline();
            setActionStatus("Could not update event because shared storage is offline.", "error");
            showOfflineMessage(document.getElementById("admin-event-list"));
        } finally {
            hideLoading();
        }
    });
}


async function init() {
    setupStorageDiagnostics();
    initSeasonControls();

    try {
        await loadEvents();
        isApiOnline = true;
        setSyncStatus(`Shared storage connected (${storageLabel}).`, "ok");
    } catch {
        handleApiOffline();
    }

    const currentPage = document.body.dataset.page;

    if (currentPage === "create") {
        initCreatePage();
        initEditEventModal();   // ✅ wire dialog once
        await renderAdminPage();
        return;
    }

    await renderPublicSignupPage();
}

init();

function updateSeasonControls() {
    const select = document.getElementById("season-select");
    if (!select) return;
    select.replaceChildren(...availableSeasons.map(name => new Option(name + (name === activeSeason ? " (Active)" : " (Archived)"), name)));
    select.value = selectedSeason;
    document.getElementById("event-form").closest("section").style.display = selectedSeason !== activeSeason ? "none" : "";
    document.getElementById("activate-season").disabled = selectedSeason === activeSeason;
    document.getElementById("season-status").textContent = selectedSeason === activeSeason ? "Accepting signups" : "Archived — read-only";
}
function initSeasonControls() {
    const select = document.getElementById("season-select");
    if (!select) return;
    select.addEventListener("change", async () => { selectedSeason = select.value; await renderAdminPage(); });
    async function manage(name, source, date) {
        showLoading("Updating season...");
        try {
            ensureOnline();
            const response = await supabaseRpc("manage_coach_season", {p_name:name,p_source:source,p_date:date});
            const payload = await response.json();
            if (!response.ok) throw new Error(payload.message || "Season update failed");
            selectedSeason = name;
            await renderAdminPage();
        } catch(e) { window.alert(e.message); } finally { await hideLoading(); }
    }
    document.getElementById("new-season").addEventListener("click", async () => {
        const name = window.prompt("New season name (for example Spring 2027):", "Spring 2027")?.trim();
        if (!name) return;
        if (availableSeasons.includes(name)) { window.alert("That season already exists."); return; }
        const source = window.confirm("Copy coaching groups and positions from " + selectedSeason + "? No coach registrations will be copied.") ? selectedSeason : null;
        if (!window.confirm("Activate " + name + " and archive " + activeSeason + "? Copied deadlines will be blank.")) return;
        await manage(name,source,null);
    });
    document.getElementById("activate-season").addEventListener("click", async () => {
        if (window.confirm("Reopen " + selectedSeason + " and archive " + activeSeason + "?")) await manage(selectedSeason,null,null);
    });
}
