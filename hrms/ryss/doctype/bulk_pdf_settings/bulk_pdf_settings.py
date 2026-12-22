# Copyright (c) 2026, Frappe Technologies Pvt. Ltd. and contributors
# For license information, please see license.txt

"""Bulk PDF Settings: one row per DocType that gets a bulk ZIP download button.

The download itself lives in hrms/api/bulk_pdf.py. Saving this form checks every row,
so a wrong value shows up here instead of failing later when someone downloads.
"""

import re

import frappe
from frappe import _
from frappe.model import no_value_fields
from frappe.model.document import Document


def split_lines(value):
	"""Small Text "one per line" value -> list (commas also accepted).

	"HR Manager\\nHR User" -> ["HR Manager", "HR User"]"""
	return [part.strip() for part in re.split(r"[\n,]+", value or "") if part.strip()]


class BulkPDFSettings(Document):
	def validate(self):
		seen = set()
		for row in self.configurations:
			if row.document_type in seen:
				throw_for_row(
					row,
					_("{0} is added more than once. Keep one row per Document Type.").format(
						frappe.bold(row.document_type)
					),
				)
			seen.add(row.document_type)

			validate_print_format(row)
			validate_roles(row)
			validate_filters(row)


def validate_print_format(row):
	"""The Print Format must belong to the row's DocType and be an HTML (Jinja) format."""
	print_format = frappe.db.get_value(
		"Print Format", row.print_format, ["doc_type", "custom_format", "html"], as_dict=True
	)
	if not print_format or print_format.doc_type != row.document_type:
		throw_for_row(
			row,
			_("Print Format {0} is not made for {1}. Please choose a print format of {1}.").format(
				frappe.bold(row.print_format), frappe.bold(row.document_type)
			),
		)
	if not print_format.custom_format or not print_format.html:
		throw_for_row(
			row,
			_(
				"Print Format {0} must be an HTML (Jinja) print format. "
				"Print Designer and drag-and-drop formats are not supported."
			).format(frappe.bold(row.print_format)),
		)


def validate_roles(row):
	"""Every Allowed Role must exist (catches spelling mistakes)."""
	for role in split_lines(row.allowed_roles):
		if not frappe.db.exists("Role", role):
			throw_for_row(
				row,
				_("Role {0} does not exist. Please check the spelling (one role per line).").format(
					frappe.bold(role)
				),
			)


def validate_filters(row):
	"""Filter Fields must be real fields; Required Filters and Run Monthly must fit them."""
	meta = frappe.get_meta(row.document_type)
	filters = split_lines(row.filter_fields)

	for fieldname in filters:
		df = meta.get_field(fieldname)
		if not df or df.fieldtype in no_value_fields:
			throw_for_row(
				row,
				_(
					"{0} has no field {1} that can be used as a filter. "
					"Use the field name (like {2}), not the label, one per line."
				).format(
					frappe.bold(row.document_type), frappe.bold(fieldname), frappe.bold("payroll_cost_center")
				),
			)

	for fieldname in split_lines(row.required_filters):
		if fieldname not in filters:
			throw_for_row(
				row,
				_("Required filter {0} must also be added in Filter Fields.").format(frappe.bold(fieldname)),
			)

	# the monthly run fills in last month's year and month
	if row.run_monthly and not {"year", "month"} <= set(filters):
		throw_for_row(
			row,
			_("Run Monthly needs both {0} and {1} in Filter Fields.").format(
				frappe.bold("year"), frappe.bold("month")
			),
		)


def throw_for_row(row, message):
	"""Show the error with the row number in front: "Row 2: ..." """
	frappe.throw(_("Row {0}: {1}").format(row.idx, message), title=_("Bulk PDF Settings"))
