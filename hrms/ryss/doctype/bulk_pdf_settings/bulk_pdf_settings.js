// Copyright (c) 2026, Frappe Technologies Pvt. Ltd. and contributors
// For license information, please see license.txt

frappe.ui.form.on("Bulk PDF Settings", {
	setup(frm) {
		frm.set_query("document_type", "configurations", () => ({
			filters: { istable: 0, issingle: 0 },
		}));
		// only Jinja print formats of the row's Document Type
		frm.set_query("print_format", "configurations", (doc, cdt, cdn) => ({
			filters: {
				doc_type: locals[cdt][cdn].document_type,
				custom_format: 1,
				disabled: 0,
			},
		}));
	},
});
