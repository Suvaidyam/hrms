// Bulk PDF (ZIP) download
// =======================
// Adds a button to every list set up in "Bulk PDF Settings" (DocType, Print Format,
// filters, roles and button label all come from that form, nothing is hardcoded here).
//
// How it works:
//   1. List button       -> filter popup (fields from Settings)
//   2. "Generate"        -> server creates a request record and builds the ZIP in the background
//   3. Progress popup    -> shows the progress; "Cancel Download" stops the job
//   4. Corner card       -> small card while the popup is closed (draggable); click = popup
//   5. ZIP ready         -> the popup opens again with a "Download ZIP" button
//
// Card and popup show only on the downloaded DocType's pages and on Bulk Monthly Timesheet.
// On any other page a banner tells the result and hides after a few seconds; the popup
// then opens when the user goes to one of those pages. On Bulk Monthly Timesheet a ready ZIP
// shows as a banner with its own "Download ZIP" button instead of the popup.
//
// Running downloads are followed in every open tab: saved in the browser, and asked from
// the server whenever a related list or form opens (see "Startup" at the end).
//
// Server side: hrms/api/bulk_pdf.py      Styles: public/scss/bulk_pdf_download.bundle.scss
(() => {
	const API = "hrms.api.bulk_pdf";
	const PROGRESS_EVENT = "bulk_pdf_progress"; // realtime event sent by the server
	const STATUS = { PROCESSING: "Processing", COMPLETE: "Complete", FAILED: "Failed" };
	const LOG_DOCTYPE = "Bulk Monthly Timesheet"; // one record per download request
	const LOG_ROUTE = "/app/bulk-monthly-timesheet/";

	const FIELDS_PER_SECTION = 4; // filter popup: 2 columns x 2 rows, then a divider
	const POLL_SECONDS = 3; // ask the server for progress in case realtime events don't arrive
	const BANNER_SECONDS = 4; // banner on other pages when a download ends
	const DOWNLOAD_BANNER_SECONDS = 10 * 60; // "Download ZIP" banner on Bulk Monthly Timesheet
	const KEEP_TRACKING_HOURS = 24; // forget a saved download that never finished
	const STEPS = [
		{ state: "queued", label: "Queued" },
		{ state: "processing", label: "Creating PDFs" },
		{ state: "packing", label: "Packing ZIP" },
		{ state: "complete", label: "Ready" },
	];
	const FINAL_STATES = ["complete", "failed", "stopped", "deleted"];
	const STOPPED_PREFIX = "Stopped by"; // same as STOPPED_PREFIX in bulk_pdf.py

	// -----------------------------------------------------------------------
	// Saved downloads
	// Running downloads are kept in the browser (localStorage), so tracking
	// continues after closing the popup, changing the page or reloading.
	// -----------------------------------------------------------------------

	const saved_downloads = {
		key: () => `bulk_pdf_downloads:${frappe.session?.user}`,
		all() {
			try {
				return JSON.parse(localStorage.getItem(this.key())) || [];
			} catch {
				return [];
			}
		},
		save(items) {
			localStorage.setItem(this.key(), JSON.stringify(items));
		},
		add(item) {
			this.save([...this.all().filter((i) => i.record !== item.record), item]);
		},
		remove(record) {
			this.save(this.all().filter((i) => i.record !== record));
		},
	};

	// Downloads this tab is already following (so none is followed twice).
	const followed = new Set();

	// Follow every saved download this tab doesn't follow yet: after a page load, and when
	// another open tab starts a download (the browser sends "storage" to the other tabs).
	function follow_saved_downloads() {
		const oldest = Date.now() - KEEP_TRACKING_HOURS * 3600 * 1000;
		for (const item of saved_downloads.all()) {
			if (item.started_at < oldest) saved_downloads.remove(item.record);
			else if (!followed.has(item.record)) track_progress(item, { open_popup: false });
		}
	}

	// Opening a related list or form (Bulk Monthly Timesheet, or a DocType set up in Settings)
	// asks the server for this user's running downloads, so their corner card shows right away,
	// also for downloads started in another tab or browser.
	async function follow_server_downloads() {
		const page_doctype = frappe.get_route?.()?.[1];
		if (!page_doctype) return;
		if (page_doctype !== LOG_DOCTYPE && !(await get_config(page_doctype))) return;

		const running = await frappe.xcall(`${API}.get_running`).catch(() => []);
		for (const { seconds_ago, ...item } of running) {
			if (followed.has(item.record)) continue;
			item.started_at = Date.now() - seconds_ago * 1000;
			saved_downloads.add(item);
			track_progress(item, { open_popup: false });
		}
	}

	// -----------------------------------------------------------------------
	// List view button
	// -----------------------------------------------------------------------

	// setup_view runs once for every list that is opened.
	const ListView = frappe.views?.ListView;
	if (ListView) {
		const setup_view = ListView.prototype.setup_view;
		ListView.prototype.setup_view = function (...args) {
			const result = setup_view.apply(this, args);
			if (this.view_name === "List") add_button(this);
			return result;
		};
	}

	// One server call per DocType per page load. null = no button for this list.
	const config_cache = {};
	function get_config(doctype) {
		config_cache[doctype] ??= frappe.xcall(`${API}.get_config`, { doctype }).catch(() => null);
		return config_cache[doctype];
	}

	async function add_button(listview) {
		const { doctype } = listview;
		const config = await get_config(doctype);
		if (!config) return;
		listview.page.add_inner_button(__(config.button_label), () =>
			open_filter_popup(doctype, config),
		);
	}

	// -----------------------------------------------------------------------
	// Filter popup
	// -----------------------------------------------------------------------

	function open_filter_popup(doctype, config) {
		const dialog = new frappe.ui.Dialog({
			title: __(config.button_label),
			fields: two_column_layout(config.fields),
			primary_action_label: __("Generate"),
			primary_action(values) {
				dialog.hide();
				start_download(doctype, filled_values(values), config);
			},
		});
		dialog.show();
	}

	// Fields in Settings order, 2 columns, 4 fields per section:
	//   Year    | Payroll Cost Center
	//   Month   | Designation
	//   ----------------------------
	//   Batch   | Core/ Non-Core
	function two_column_layout(fields) {
		const result = [];
		for (let i = 0; i < fields.length; i += FIELDS_PER_SECTION) {
			const section = fields.slice(i, i + FIELDS_PER_SECTION);
			const left_count = Math.ceil(section.length / 2);
			if (i) result.push({ fieldtype: "Section Break", fieldname: `section_${i}` });
			result.push(...section.slice(0, left_count).map(with_default));
			result.push({ fieldtype: "Column Break", fieldname: `column_${i}` });
			result.push(...section.slice(left_count).map(with_default));
		}
		return result;
	}

	// Year and Month start at the current year/month (if the field allows that value).
	function with_default(field) {
		const now = new Date();
		const defaults = { year: String(now.getFullYear()), month: String(now.getMonth() + 1) };
		const value = defaults[field.fieldname];
		const options = field.fieldtype === "Select" ? (field.options || "").split("\n") : null;
		if (value && (!options || options.includes(value))) return { ...field, default: value };
		return field;
	}

	function filled_values(values) {
		const is_empty = (value) => [undefined, null, "", 0].includes(value);
		return Object.fromEntries(Object.entries(values).filter(([, value]) => !is_empty(value)));
	}

	// "Employee Monthly Timesheet · Year 2025 · Month 12"
	function describe(doctype, filters, config) {
		const labels = Object.fromEntries(config.fields.map((f) => [f.fieldname, f.label]));
		const parts = Object.entries(filters).map(
			([key, value]) => `${labels[key] || key} ${value}`,
		);
		return [__(doctype), ...parts].join(" · ");
	}

	// -----------------------------------------------------------------------
	// Start and track a download
	// -----------------------------------------------------------------------

	function start_download(doctype, filters, config) {
		frappe.call({
			method: `${API}.generate`,
			args: { doctype, filters },
			freeze: true,
			freeze_message: __("Starting your download..."),
			callback(r) {
				const record = r.message?.record;
				if (r.exc || !record) return;

				const item = {
					record,
					doctype,
					subtitle: describe(doctype, filters, config),
					started_at: Date.now(),
				};
				saved_downloads.add(item);
				track_progress(item, { open_popup: true });
			},
		});
	}

	// Progress comes from realtime events (socket.io) and, as a fallback,
	// from asking the server every few seconds. Stops when the download ends.
	function track_progress(item, { open_popup }) {
		const { record } = item;
		followed.add(record);
		const popup = new ProgressPopup(item, open_popup);
		let finished = false;

		const finish = () => {
			finished = true;
			clearInterval(poll_timer);
			frappe.realtime.off(PROGRESS_EVENT, on_progress);
			saved_downloads.remove(record);
		};

		const on_progress = (data) => {
			if (finished || data?.record !== record) return;
			if (data.status === STATUS.COMPLETE || data.status === STATUS.FAILED) finish();
			popup.update(data);
		};

		const poll = async () => {
			const data = await frappe
				.xcall(`${API}.get_progress`, { log_name: record })
				.catch(() => undefined); // network hiccup: try again next time
			if (data === undefined || finished) return;
			if (data === null) {
				// the request record was deleted
				finish();
				popup.deleted();
				return;
			}
			on_progress(data);
		};

		frappe.realtime.on(PROGRESS_EVENT, on_progress);
		const poll_timer = setInterval(poll, POLL_SECONDS * 1000);
		poll();
	}

	// -----------------------------------------------------------------------
	// Progress popup
	// states: queued -> processing -> packing -> complete | failed | stopped | deleted
	// -----------------------------------------------------------------------

	class ProgressPopup {
		constructor({ record, doctype, subtitle, started_at }, open_popup) {
			this.record = record;
			this.doctype = doctype;
			this.subtitle = subtitle;
			this.started_at = started_at || Date.now();
			this.state = "queued";
			this.data = {}; // last progress received from the server

			this.make_dialog();
			this.card = new CornerCard(this);
			this.render();
			this.clock = setInterval(() => this.render_time(), 1000);

			if (open_popup) this.open();
			else this.card.show();
		}

		// A new Frappe dialog every time it opens: re-showing a closed one is not
		// reliable (Frappe closes dialogs on page change).
		make_dialog() {
			this.dialog = new frappe.ui.Dialog({
				title: __("Bulk Download"),
				fields: [{ fieldtype: "HTML", fieldname: "body" }],
			});
			this.dialog.$wrapper.addClass("bp-dialog");
			this.$body = $(`<div class="bulk-pdf-progress"></div>`).appendTo(
				this.dialog.fields_dict.body.$wrapper,
			);

			// Closing the popup never stops the job: the corner card takes over.
			this.dialog.onhide = () => {
				if (this.is_final()) return this.card.remove();
				this.card.show();
				if (!this.card.is_on_its_page()) return;
				frappe.show_alert(
					{
						message: __(
							"Your ZIP is still being prepared. Progress is shown at the bottom right.",
						),
						indicator: "blue",
					},
					6,
				);
			};
		}

		open() {
			if (this.dialog.display) return;
			if (this.dialog_used) {
				this.dialog.$wrapper.remove();
				this.make_dialog();
			}
			this.dialog_used = true;
			this.card.hide();
			this.render();
			this.set_buttons();
			this.dialog.show();
		}

		is_final() {
			return FINAL_STATES.includes(this.state);
		}

		// New progress from the server.
		update(data) {
			const { status, done = 0, total = 0 } = data;

			// Realtime counts every PDF, polling only every ~5%: never move backwards.
			if (status === STATUS.PROCESSING && (this.data.done || 0) > done) return;

			if (status === STATUS.COMPLETE) this.state = "complete";
			else if (status === STATUS.FAILED)
				this.state = data.message?.startsWith(STOPPED_PREFIX) ? "stopped" : "failed";
			else if (status === STATUS.PROCESSING && total && done >= total)
				this.state = "packing";
			else if (status === STATUS.PROCESSING && total) this.state = "processing";
			else this.state = "queued";

			this.data = data;
			if (this.state === "processing") this.remember_speed_start(done);
			this.render();

			if (this.is_final()) this.on_finished();
			else this.card.render();
		}

		deleted() {
			this.state = "deleted";
			this.data = {};
			this.render();
			this.on_finished();
		}

		// Show the result popup, also when the user had closed it.
		// On other pages it waits until the user opens one of the two DocTypes.
		on_finished() {
			clearInterval(this.clock);
			this.card.remove();

			if (this.dialog.display) this.set_buttons();
			else if (this.card.is_on_its_page()) this.show_result();
			else this.show_result_on_its_page();
		}

		show_result_on_its_page() {
			// A banner here that hides by itself; the full popup waits for its page.
			const open_hint = __("Open {0} to see it.", [__(LOG_DOCTYPE)]);
			const messages = {
				complete: [
					__("Your ZIP is ready"),
					__("Open {0} to download it.", [__(LOG_DOCTYPE)]),
					"green",
				],
				failed: [__("Bulk download failed"), open_hint, "red"],
				stopped: [__("Bulk download stopped"), open_hint, "orange"],
				deleted: [__("Download request deleted"), "", "orange"],
			};
			const [title, hint, color] = messages[this.state];
			show_banner({
				title,
				hint,
				color,
				subtitle: this.subtitle,
				// going there shows the result
				on_hint_click: () => frappe.set_route("List", LOG_DOCTYPE),
			});
			if (this.state === "deleted") return;

			// Frappe's router.off() cannot remove a handler, so a shown result ignores the event.
			frappe.router?.on?.("change", () => {
				if (this.result_shown || !this.card.is_on_its_page()) return;
				this.show_result();
			});
		}

		show_result() {
			this.result_shown = true;
			if (this.state === "deleted") {
				frappe.show_alert(
					{ message: __("The download request was deleted."), indicator: "orange" },
					8,
				);
				return;
			}

			const complete = this.state === "complete";
			if (complete && frappe.get_route?.()?.[1] === LOG_DOCTYPE) {
				// on the request list a banner is enough: it has its own Download ZIP button
				show_banner({
					title: __("Your ZIP is ready"),
					hint: __("Download ZIP"),
					color: "green",
					subtitle: this.subtitle,
					on_hint_click: () => this.download_zip(),
					seconds: DOWNLOAD_BANNER_SECONDS,
				});
			} else {
				this.open();
			}
			if (complete) frappe.utils.play_sound?.("submit");
		}

		download_zip() {
			window.open(encodeURI(this.data.file_url), "_blank");
		}

		set_buttons() {
			const dialog = this.dialog;
			// red "Cancel Download" while running, normal grey button afterwards
			dialog.get_secondary_btn().toggleClass("bp-cancel-btn", !this.is_final());

			if (!this.is_final()) {
				dialog.set_primary_action(__("Run in Background"), () => dialog.hide());
				dialog.set_secondary_action(() => this.confirm_stop());
				dialog.set_secondary_action_label(__("Cancel Download"));
				return;
			}

			if (this.state === "complete" && this.data.file_url) {
				dialog.set_primary_action(__("Download ZIP"), () => this.download_zip());
			} else {
				dialog.set_primary_action(__("Close"), () => dialog.hide());
			}

			if (this.state === "deleted") {
				dialog.get_secondary_btn().addClass("hide");
				return;
			}
			dialog.set_secondary_action(() => {
				dialog.hide();
				frappe.set_route("Form", LOG_DOCTYPE, this.record);
			});
			dialog.set_secondary_action_label(__("View Request"));
		}

		// Cancel Download button: ask first, then the server ends the job (the request becomes Failed).
		// The popup switches to "Download stopped" through the normal progress updates.
		confirm_stop() {
			frappe.confirm(
				__(
					"Cancel this download? The PDFs made so far will be discarded and the request will be marked as Failed.",
				),
				() =>
					frappe.call({
						method: `${API}.stop`,
						args: { log_name: this.record },
						freeze: true,
						freeze_message: __("Cancelling the download..."),
					}),
			);
		}

		// --- numbers ---

		percent() {
			const { done = 0, total = 0 } = this.data;
			if (this.state === "complete") return 100;
			return total ? Math.floor((done * 100) / total) : 0;
		}

		counts() {
			const { done = 0, total = 0, failed = 0 } = this.data;
			if (this.state === "complete") {
				// realtime sends `generated`; the polled summary ("Done: 270 of 273") gives `done`
				return { total, ready: this.data.generated ?? done, remaining: 0, failed };
			}
			// while running, `done` counts PDFs tried (made + failed)
			return {
				total,
				ready: Math.max(done - failed, 0),
				remaining: Math.max(total - done, 0),
				failed,
			};
		}

		// Remember when PDFs started coming, to estimate the time left.
		remember_speed_start(done) {
			if (!this.speed_start && done > 0) this.speed_start = { time: Date.now(), done };
		}

		time_left() {
			if (!this.speed_start) return "";
			const { done = 0, total = 0 } = this.data;
			const seconds = (Date.now() - this.speed_start.time) / 1000;
			const made = done - this.speed_start.done;
			if (made < 3 || seconds < 5) return __("Estimating time left...");

			const left = ((total - done) * seconds) / made;
			if (left < 60) return __("Less than a minute left");
			return __("About {0} min left", [Math.ceil(left / 60)]);
		}

		// "Elapsed 1:05 · About 2 min left"
		time_text() {
			if (this.is_final() || this.state === "queued") return "";
			const elapsed = __("Elapsed {0}", [format_duration(Date.now() - this.started_at)]);
			const left = this.state === "processing" ? this.time_left() : "";
			return [elapsed, left].filter(Boolean).join(" · ");
		}

		// --- drawing ---

		render() {
			const view = state_view(this.state);
			const counts = this.counts();
			const esc = frappe.utils.escape_html;
			const show_hint = this.state === "failed";

			this.$body.attr("data-state", this.state).html(`
				<div class="bp-hero">
					${ring_html(this.state, this.percent(), view)}
					<div class="bp-titles">
						<div class="bp-status">${view.status}</div>
						<div class="bp-subtitle" title="${esc(this.subtitle)}">${subtitle_html(this.subtitle)}</div>
						<div class="bp-time"></div>
						<div class="bp-request">${__("Request")}: ${request_link(this.record)}</div>
					</div>
				</div>

				${steps_html(this.state)}
				${counts.total ? stats_html(counts) : ""}

				<div class="bp-message">${view.message || esc(this.data.message || "")}</div>
				${show_hint ? `<p class="bp-hint">${view.hint}</p>` : ""}
			`);
			this.render_time();
		}

		render_time() {
			this.$body.find(".bp-time").text(this.time_text());
			this.card.render_time();
		}
	}

	// -----------------------------------------------------------------------
	// Corner card (bottom right) while the popup is closed. Click = open popup.
	// Shown only on the pages of the downloaded DocType and of the request DocType.
	// It can be dragged anywhere; the place is remembered (see make_draggable).
	// -----------------------------------------------------------------------

	class CornerCard {
		constructor(popup) {
			this.popup = popup;
			this.$card = $(`<div class="bp-dock-card hidden" role="button" tabindex="0"></div>`)
				.on("click keydown", (e) => {
					if (e.type === "keydown" && !["Enter", " "].includes(e.key)) return;
					this.popup.open();
				})
				.appendTo(card_container());

			// Frappe's router.off() cannot remove a handler, so a removed card ignores the event.
			this.removed = false;
			this.on_page_change = () => {
				if (!this.removed) this.$card.toggleClass("bp-off-page", !this.is_on_its_page());
			};
			frappe.router?.on?.("change", this.on_page_change);
			this.on_page_change();
		}

		is_on_its_page() {
			const page_doctype = frappe.get_route?.()?.[1];
			return [LOG_DOCTYPE, this.popup.doctype].includes(page_doctype);
		}

		show() {
			this.render();
			this.$card.removeClass("hidden");
		}

		hide() {
			this.$card.addClass("hidden");
		}

		remove() {
			this.removed = true;
			this.$card.remove();
		}

		render() {
			const { popup } = this;
			const view = state_view(popup.state);
			const esc = frappe.utils.escape_html;

			this.$card.attr("data-state", popup.state).html(`
				<div class="bp-dock-top">
					<span class="bp-dock-icon">${view.icon}</span>
					<span class="bp-dock-status">${view.status}</span>
					${view.show_percent ? `<span class="bp-dock-percent">${popup.percent()}%</span>` : ""}
				</div>
				<div class="bp-dock-subtitle" title="${esc(popup.subtitle)}">${esc(popup.subtitle)}</div>
				<div class="progress bp-dock-bar">
					<div class="progress-bar ${view.bar_class}"
						style="width: ${view.show_percent ? popup.percent() : 100}%"></div>
				</div>
				<div class="bp-dock-time"></div>
			`);
			this.render_time();
		}

		render_time() {
			const text = this.popup.time_text() || __("Click to see details");
			this.$card.find(".bp-dock-time").text(text);
		}
	}

	function card_container() {
		let $container = $(".bp-dock");
		if (!$container.length) {
			$container = $(`<div class="bp-dock"></div>`).appendTo("body");
			make_draggable($container[0]);
		}
		return $container;
	}

	// Drag the cards with the mouse (or finger). The place is saved in the browser,
	// so the cards come back there after a reload. A short click still opens the popup.
	const POSITION_KEY = "bulk_pdf_card_position";
	const DRAG_START_PX = 5; // smaller moves count as a click

	function make_draggable(el) {
		let drag = null;

		const saved = JSON.parse(localStorage.getItem(POSITION_KEY) || "null");
		if (saved) requestAnimationFrame(() => move_to(el, saved.left, saved.top));

		el.addEventListener("pointerdown", (e) => {
			if (e.button !== 0) return;
			const { left, top } = el.getBoundingClientRect();
			drag = { x: e.clientX, y: e.clientY, left, top, moved: false };
		});

		window.addEventListener("pointermove", (e) => {
			if (!drag) return;
			const dx = e.clientX - drag.x;
			const dy = e.clientY - drag.y;
			if (!drag.moved && Math.hypot(dx, dy) < DRAG_START_PX) return;
			drag.moved = true;
			el.classList.add("bp-dragging");
			move_to(el, drag.left + dx, drag.top + dy);
		});

		window.addEventListener("pointerup", () => {
			if (drag?.moved) {
				const position = {
					left: parseFloat(el.style.left),
					top: parseFloat(el.style.top),
				};
				localStorage.setItem(POSITION_KEY, JSON.stringify(position));
				el.classList.remove("bp-dragging");
				// the click that follows this drop must not open the popup
				el.addEventListener("click", (e) => e.stopPropagation(), {
					capture: true,
					once: true,
				});
			}
			drag = null;
		});
	}

	// Place the cards at left/top, kept inside the window.
	function move_to(el, left, top) {
		const max_left = window.innerWidth - el.offsetWidth;
		const max_top = window.innerHeight - el.offsetHeight;
		Object.assign(el.style, {
			left: `${Math.max(0, Math.min(left, max_left))}px`,
			top: `${Math.max(0, Math.min(top, max_top))}px`,
			right: "auto",
			bottom: "auto",
		});
	}

	// -----------------------------------------------------------------------
	// Texts and icons for each state
	// -----------------------------------------------------------------------

	function state_view(state) {
		const spinner = `<span class="spinner-border spinner-border-sm" role="status"></span>`;
		const moving_bar = "progress-bar-striped progress-bar-animated";

		const views = {
			queued: {
				icon: spinner,
				status: __("Waiting in queue"),
				message: __("It will start as soon as the server is free."),
				bar_class: `${moving_bar} bp-bar-waiting`,
			},
			processing: {
				icon: spinner,
				status: __("Creating PDFs"),
				message: __(
					"You can close this window. The ZIP keeps building in the background.",
				),
				bar_class: moving_bar,
				show_percent: true,
			},
			packing: {
				icon: spinner,
				status: __("Packing the ZIP"),
				message: __("Almost done..."),
				bar_class: moving_bar,
				show_percent: true,
			},
			complete: {
				icon: frappe.utils.icon("solid-success", "lg"),
				status: __("Your ZIP is ready"),
				message: __("Click Download ZIP to save it."),
				bar_class: "bg-success",
				show_percent: true,
			},
			failed: {
				icon: frappe.utils.icon("solid-error", "lg"),
				status: __("Could not create the ZIP"),
				// message: the server's reason (Track Records)
				hint: __(
					"Please try again. If it fails again, open the request and share its Error Log with your administrator.",
				),
				bar_class: "bg-danger",
			},
			stopped: {
				icon: frappe.utils.icon("solid-error", "lg"),
				status: __("Download stopped"),
				// message: who stopped it and how far it got (Track Records)
				bar_class: "bg-secondary",
			},
			deleted: {
				icon: frappe.utils.icon("solid-error", "lg"),
				status: __("Request deleted"),
				message: __("This download request was deleted, so the ZIP will not be created."),
				bar_class: "bg-secondary",
			},
		};
		return views[state];
	}

	// -----------------------------------------------------------------------
	// HTML pieces
	// -----------------------------------------------------------------------

	// Round progress ring with the percent (or the state icon) in the middle.
	function ring_html(state, percent, view) {
		const radius = 42;
		const length = 2 * Math.PI * radius;
		let filled = 1; // finished: full ring
		if (state === "queued") filled = 0.25; // a spinning quarter
		if (state === "processing" || state === "packing") filled = percent / 100;

		const center =
			view.show_percent && state !== "complete"
				? `<span class="bp-ring-percent">${percent}<small>%</small></span>`
				: view.icon;

		return `
			<div class="bp-ring">
				<svg viewBox="0 0 100 100" aria-hidden="true">
					<circle class="bp-ring-track" cx="50" cy="50" r="${radius}"></circle>
					<circle class="bp-ring-fill" cx="50" cy="50" r="${radius}"
						stroke-dasharray="${length}" stroke-dashoffset="${length * (1 - filled)}"></circle>
				</svg>
				<div class="bp-ring-center">${center}</div>
			</div>`;
	}

	// Queued → Creating PDFs → Packing ZIP → Ready (hidden when failed / stopped / deleted)
	function steps_html(state) {
		const current = STEPS.findIndex((step) => step.state === state);
		if (current === -1) return "";

		const steps = STEPS.map((step, i) => {
			let step_class = "";
			if (i < current || state === "complete") step_class = "done";
			else if (i === current) step_class = "active";

			const mark = step_class === "done" ? "&#10003;" : i + 1;
			return `
				<div class="bp-step ${step_class}">
					<span class="bp-step-dot">${mark}</span>
					<span>${__(step.label)}</span>
				</div>`;
		});
		return `<div class="bp-steps">${steps.join('<div class="bp-step-line"></div>')}</div>`;
	}

	function stats_html({ ready, remaining, failed }) {
		const box = (value, label, extra_class = "") => `
			<div class="bp-stat ${extra_class}">
				<div class="bp-stat-value">${value}</div>
				<div class="bp-stat-label">${label}</div>
			</div>`;

		return `
			<div class="bp-stats">
				${box(ready, __("Ready"), "bp-stat-ready")}
				${box(remaining, __("Remaining"))}
				${box(failed, __("Failed"), failed ? "bp-stat-failed" : "")}
			</div>`;
	}

	// "Employee Monthly Timesheet · Year 2025 · Month 12"
	//   -> DocType as text, each filter ("Year 2025", "Month 12") as a highlighted chip, with a • between
	function subtitle_html(subtitle) {
		const esc = frappe.utils.escape_html;
		const [doctype, ...filters] = (subtitle || "").split(" · ");
		const chips = filters.map((filter) => `<span class="bp-filter">${esc(filter)}</span>`);
		const separator = `<span class="bp-filter-sep">•</span>`;
		return `${esc(doctype)} ${chips.join(separator)}`;
	}

	// Banner at the top of the page that hides by itself after `seconds`.
	function show_banner({
		title,
		hint,
		color,
		subtitle,
		on_hint_click,
		seconds = BANNER_SECONDS,
	}) {
		const esc = frappe.utils.escape_html;
		const icons = { green: "solid-success", red: "solid-error", orange: "solid-warning" };
		$(".bp-banner").remove(); // only one at a time

		const $banner = $(`
			<div class="bp-banner" data-color="${color}" role="status">
				<div class="bp-banner-icon">${frappe.utils.icon(icons[color], "lg")}</div>
				<div class="bp-banner-text">
					<div class="bp-banner-title">${esc(title)}</div>
					<div class="bp-banner-filters">${subtitle_html(subtitle)}</div>
				</div>
				${hint ? `<button type="button" class="bp-banner-hint">${esc(hint)}</button>` : ""}
				<button type="button" class="bp-banner-close" aria-label="${__("Close")}">
					${frappe.utils.icon("close", "sm")}
				</button>
				<div class="bp-banner-timer"></div>
			</div>`)
			.css({
				top: $(".navbar").outerHeight() || 0,
				"--bp-banner-seconds": `${seconds}s`,
			})
			.appendTo("body");

		const hide = () => {
			$banner.addClass("bp-banner-hiding");
			setTimeout(() => $banner.remove(), 300);
		};
		$banner.find(".bp-banner-close").on("click", hide);
		$banner.find(".bp-banner-hint").on("click", () => {
			hide();
			on_hint_click?.();
		});
		setTimeout(hide, seconds * 1000);
	}

	function request_link(record) {
		const href = LOG_ROUTE + encodeURIComponent(record);
		return `<a href="${href}" target="_blank">${frappe.utils.escape_html(record)}</a>`;
	}

	// 65000 -> "1:05"
	function format_duration(ms) {
		const seconds = Math.floor(ms / 1000);
		return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
	}

	// -----------------------------------------------------------------------
	// Startup
	// -----------------------------------------------------------------------

	$(document).one("app_ready", () => {
		follow_saved_downloads();
		follow_server_downloads();
		frappe.router?.on?.("change", follow_server_downloads);
	});

	window.addEventListener("storage", (e) => {
		if (e.key === saved_downloads.key()) follow_saved_downloads();
	});
})();
