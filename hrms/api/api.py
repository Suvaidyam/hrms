import os
import queue
import re
import threading
import traceback
import zipfile

import frappe
from frappe import _
from frappe.utils import add_months, cint, getdate, now_datetime
from frappe.utils.pdf import get_pdf


@frappe.whitelist(allow_guest=True)
def get_travel_costing(employee=None, limit=None):
    # If no employee is provided, get the current user's employee ID
    if not employee:
        current_user = frappe.session.user
        employee = frappe.get_value("Employee", {"user_id": current_user}, "name")

    # Prepare the SQL query with parameterized values
    sql = """
        SELECT 
            TravelCosting.expense_type, 
            TravelCosting.total_amount, 
            Employee.name, 
            Employee.employee_name
        FROM 
            `tabTravel Request` AS Employee 
        LEFT JOIN
            `tabTravel Request Costing` AS TravelCosting
        ON 
            TravelCosting.parent = Employee.name
        WHERE 
            Employee.employee = %s
    """
    
    # Append LIMIT clause if specified
    if limit is not None:
        sql += " LIMIT %s"

    # Execute the query with parameters
    result = frappe.db.sql(sql,as_dict=True)
    
    return result

@frappe.whitelist(allow_guest=True)
def set_remark(remark,dt,dn):
    new_remark = frappe.new_doc('Remarks')
    new_remark.remarks = remark
    new_remark.document_type = dt
    new_remark.document = dn
    new_remark.insert(ignore_permissions=True)

@frappe.whitelist(allow_guest=True)
def get_workflow_states():
    return frappe.get_all('Workflow State', filters={'custom_show_remarks':1}, pluck='workflow_state_name', ignore_permissions=True)

@frappe.whitelist(allow_guest=True)
def show_remark(dt,dn):
    remark_list = frappe.get_list('Remarks', filters={'document_type':dt,'document':dn}, order_by="creation desc", limit_page_length="1",fields=['remarks','closed'],ignore_permissions=True)
    if len(remark_list) > 0 and remark_list[0].closed != 1:
        return [remark_list[0].remarks]
    else:
        return []



# ---------------------------------------------------------------------------
# Bulk Monthly Timesheet PDF generation
# ---------------------------------------------------------------------------

TIMESHEET_DT = "Employee Monthly Timesheet"
BULK_DT = "Bulk Monthly Timesheet"
TIMESHEET_PRINT_FORMAT = "Monthly Timesheet"
BULK_ALLOWED_ROLES = ("HR Manager",)
OPTIONAL_FILTER_FIELDS = ("work_location", "payroll_cost_center", "designation", "batch", "core")

# Parallel wkhtmltopdf processes. Override per site with
# `bench --site <site> set-config bulk_timesheet_pdf_workers 4` (1 = sequential).
DEFAULT_PDF_WORKERS = 3
# Progress is saved to the DB about this many times per job (realtime events go out per record).
PROGRESS_STEPS = 20
PROGRESS_EVENT = "bulk_timesheet_progress"


def _resolve_period(year=None, month=None):
    """Return (year, month) as strings, matching how they are stored ("2026", "1").

    With no input (monthly scheduler, runs on the 1st) it falls back to the previous month.
    """
    year, month = cint(year), cint(month)
    if not year or not month:
        previous = add_months(getdate(), -1)
        year, month = previous.year, previous.month
    if not 1 <= month <= 12:
        frappe.throw(_("Invalid month: {0}").format(month))
    return str(year), str(month)


def _clean_options(**options):
    return {key: value for key, value in options.items() if key in OPTIONAL_FILTER_FIELDS and value}


def _build_filters(year, month, options):
    meta = frappe.get_meta(TIMESHEET_DT)
    filters = {"docstatus": ["!=", 2], "year": year, "month": month}
    for field, value in options.items():
        if not meta.has_field(field):
            # Fail loudly instead of silently returning every employee.
            frappe.throw(_("{0} has no field '{1}', cannot filter on it").format(TIMESHEET_DT, field))
        filters[field] = value
    return filters


def _describe(year, month, options):
    parts = [f"Month: {month}", f"Year: {year}"]
    parts += [f"{frappe.unscrub(key)}: {value}" for key, value in options.items()]
    return ", ".join(parts)


def get_timesheet_records(year, month, **options):
    """Names of matching timesheets. Not whitelisted: get_all bypasses permissions."""
    return frappe.get_all(
        TIMESHEET_DT,
        filters=_build_filters(year, month, _clean_options(**options)),
        pluck="name",
        order_by="name asc",
    )


@frappe.whitelist()
def generate_bulk_timesheet_pdfs(
    year=None,
    month=None,
    work_location=None,
    payroll_cost_center=None,
    designation=None,
    batch=None,
    core=None,
):
    """Create a Bulk Monthly Timesheet record and queue the ZIP build."""
    frappe.only_for(BULK_ALLOWED_ROLES)

    year, month = _resolve_period(year, month)
    options = _clean_options(
        work_location=work_location,
        payroll_cost_center=payroll_cost_center,
        designation=designation,
        batch=batch,
        core=core,
    )

    if not frappe.db.exists(TIMESHEET_DT, _build_filters(year, month, options)):
        frappe.throw(_("No timesheets found for {0}").format(_describe(year, month, options)))

    record_name = None
    try:
        record_name = _create_bulk_record(year, month, options)
        frappe.db.commit()  # the job must be able to read the record
        _enqueue_bulk_job(record_name, year, month, options)
        return {"message": "Bulk generation started", "record": record_name}
    except frappe.ValidationError:
        raise  # user-facing validation messages, nothing to log
    except Exception:
        frappe.db.rollback()
        log = frappe.log_error(
            title="Bulk Timesheet: could not start job" + (f" ({record_name})" if record_name else ""),
            message=f"{_describe(year, month, options)}\nUser: {frappe.session.user}\n\n{frappe.get_traceback()}",
            reference_doctype=BULK_DT,
            reference_name=record_name,
        )
        if record_name:  # record was saved but the job never queued (e.g. Redis down)
            frappe.db.set_value(BULK_DT, record_name, {
                "status": "Failed",
                "track_records": _failed_text("Could not queue job", log.name if log else None),
            })
        frappe.db.commit()  # keep the log even though the request fails
        frappe.throw(_("Could not start bulk timesheet generation. Details are in the Error Log."))


def _create_bulk_record(year, month, options):
    bulk_meta = frappe.get_meta(BULK_DT)
    doc = frappe.get_doc(
        {
            "doctype": BULK_DT,
            "user": frappe.session.user,
            "request_date": now_datetime(),
            "year": year,
            "month": month,
            "status": "Pending",
            # store only the filters this DocType has fields for
            **{key: value for key, value in options.items() if bulk_meta.has_field(key)},
        }
    ).insert(ignore_permissions=True)
    return doc.name


def _enqueue_bulk_job(record_name, year, month, options):
    timeout = cint(frappe.db.get_single_value("Background Job Configuration", "timeout")) or 7200
    frappe.enqueue(
        "hrms.api.api.background_timesheet_pdfs",
        queue="long",
        timeout=timeout,
        job_id=f"bulk_timesheet::{record_name}",
        deduplicate=True,
        record_name=record_name,
        year=year,
        month=month,
        options=options,
        user=frappe.session.user,
    )


def background_timesheet_pdfs(record_name, year, month, options=None, user=None):
    """Background job: render one PDF per timesheet and pack them into one private ZIP."""
    options = options or {}
    user = user or frappe.session.user
    zip_path = None

    try:
        names = get_timesheet_records(year, month, **options)
        if not names:
            log = _log_bulk_error(
                record_name,
                "No timesheets found",
                f"No timesheets matched {_describe(year, month, options)} when the job ran.",
            )
            _set_bulk_status(record_name, "Failed", user, track_records=_failed_text("No timesheets found", log))
            return

        total = len(names)
        _set_bulk_status(record_name, "Processing", user, track_records=f"0 of {total}", total=total)

        print_format = frappe.db.get_value(
            "Print Format", TIMESHEET_PRINT_FORMAT, ["html", "css"], as_dict=True
        )
        if not print_format or not print_format.html:
            frappe.throw(_("Print Format {0} not found or empty").format(TIMESHEET_PRINT_FORMAT))

        # Unique per request so jobs with different filters never overwrite each other.
        zip_name = f"Employee_Monthly_Timesheet_{month}_{year}_{_safe_filename(record_name)}.zip"
        zip_path = frappe.get_site_path("private", "files", zip_name)

        generated = failed = 0
        first_error = None
        step = max(1, total // PROGRESS_STEPS)

        # PDFs are already compressed: ZIP_STORED avoids burning CPU for ~0% gain.
        # PDFs are written straight into the ZIP: no temp files on disk.
        with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_STORED) as zf:
            for done, (name, pdf, error) in enumerate(_iter_timesheet_pdfs(names, print_format, user), 1):
                if pdf:
                    zf.writestr(f"{_safe_filename(name)}.pdf", pdf)
                    generated += 1
                else:
                    failed += 1
                    first_error = first_error or error
                    frappe.log_error(
                        title=f"Bulk Timesheet {record_name}: PDF failed for {name}",
                        message=error,
                        reference_doctype=TIMESHEET_DT,
                        reference_name=name,
                    )
                _report_progress(
                    record_name, user, done, total, generated, failed,
                    save=done % step == 0 or done == total,
                )

        summary = f"{generated} of {total} completed ({failed} failed)"
        if not generated:
            os.remove(zip_path)
            zip_path = None
            log = _log_bulk_error(
                record_name,
                f"All {total} PDFs failed",
                f"{_describe(year, month, options)}\n\nFirst error:\n{first_error}",
            )
            _set_bulk_status(
                record_name, "Failed", user,
                track_records=_failed_text(summary, log), total=total, failed=failed,
            )
            return

        file_doc = frappe.get_doc(
            {
                "doctype": "File",
                "file_name": zip_name,
                "file_url": f"/private/files/{zip_name}",
                "is_private": 1,
                "attached_to_doctype": BULK_DT,
                "attached_to_name": record_name,
            }
        ).insert(ignore_permissions=True)

        _set_bulk_status(
            record_name,
            "Completed",
            user,
            url_autogenerated_file=file_doc.file_url,
            track_records=summary,
            total=total,
            generated=generated,
            failed=failed,
        )

    except Exception as e:
        frappe.db.rollback()
        log = _log_bulk_error(record_name, "Generation failed")  # message = full traceback
        if zip_path and os.path.exists(zip_path):
            os.remove(zip_path)
        try:
            _set_bulk_status(
                record_name, "Failed", user,
                track_records=_failed_text(f"Failed: {str(e)[:80]}", log),
            )
        except Exception:
            # even the status update failed (e.g. DB down) - keep that in the log too
            _log_bulk_error(record_name, "Could not mark record as Failed")


def _iter_timesheet_pdfs(names, print_format, user):
    """Yield (name, pdf_bytes | None, error | None) for every name, in completion order.

    wkhtmltopdf runs as a separate process per PDF, so threads give real parallelism.
    Each worker thread needs its own Frappe site context and DB connection.
    """
    workers = min(cint(frappe.conf.get("bulk_timesheet_pdf_workers")) or DEFAULT_PDF_WORKERS, len(names))

    if workers <= 1:
        render = _make_renderer(print_format)
        for name in names:
            yield _render_one(render, name)
        return

    results = queue.Queue()
    site, sites_path = frappe.local.site, frappe.local.sites_path
    threads = [
        threading.Thread(
            target=_pdf_worker,
            args=(site, sites_path, user, names[i::workers], print_format, results),
            daemon=True,
        )
        for i in range(workers)
    ]
    for thread in threads:
        thread.start()

    # Every worker puts exactly one result per name it owns (even on failure),
    # so this never blocks forever.
    for _ in range(len(names)):
        yield results.get()

    for thread in threads:
        thread.join()


def _pdf_worker(site, sites_path, user, names, print_format, results):
    sent = 0
    try:
        frappe.init(site=site, sites_path=sites_path)
        frappe.connect()
        frappe.set_user(user)
        render = _make_renderer(print_format)
        for name in names:
            results.put(_render_one(render, name))
            sent += 1
    except Exception:
        error = traceback.format_exc()
        for name in names[sent:]:
            results.put((name, None, error))
    finally:
        try:
            frappe.destroy()
        except Exception:
            pass


def _make_renderer(print_format):
    """Compile the Jinja template once instead of once per employee."""
    template = frappe.get_jenv().from_string(print_format.html)
    style = f"<style>{print_format.css or ''}</style>"

    def render(name):
        doc = frappe.get_doc(TIMESHEET_DT, name)
        return get_pdf(style + template.render({"doc": doc}))

    return render


def _render_one(render, name):
    try:
        return name, render(name), None
    except Exception:
        return name, None, traceback.format_exc()


def _safe_filename(value):
    return re.sub(r"[^\w.-]+", "_", str(value))


def _set_bulk_status(record_name, status, user, track_records=None, url_autogenerated_file=None, **stats):
    """Persist a status change and push it to the browser. `stats` only go to the event."""
    values = {"status": status}
    if track_records:
        values["track_records"] = track_records
    if url_autogenerated_file:
        values["url_autogenerated_file"] = url_autogenerated_file
    frappe.db.set_value(BULK_DT, record_name, values)
    frappe.db.commit()
    _notify_doc_update(record_name)
    _publish_progress(
        record_name,
        user,
        status=status,
        message=track_records,
        file_url=url_autogenerated_file,
        percent=100 if status == "Completed" else 0,
        **stats,
    )


def _report_progress(record_name, user, done, total, generated, failed, save=False):
    """Realtime event for every PDF (cheap Redis publish); DB write only when `save`."""
    if save:
        frappe.db.set_value(BULK_DT, record_name, "track_records", f"{done} of {total}")
        frappe.db.commit()
        _notify_doc_update(record_name)
    _publish_progress(
        record_name,
        user,
        status="Processing",
        message=f"{done} of {total}",
        done=done,
        total=total,
        generated=generated,
        failed=failed,
        percent=round(done * 100 / total, 1) if total else 0,
    )


def _log_bulk_error(record_name, title, message=None):
    """Write an Error Log linked to the Bulk Monthly Timesheet record and return its name.
    With no message, Frappe stores the current traceback."""
    try:
        log = frappe.log_error(
            title=f"Bulk Timesheet {record_name}: {title}",
            message=message,
            reference_doctype=BULK_DT,
            reference_name=record_name,
        )
        frappe.db.commit()
        return log.name if log else None
    except Exception:
        return None


def _failed_text(text, log_name):
    """Track Records value for a failed job, pointing at the Error Log entry."""
    return f"{text} - Error Log: {log_name}" if log_name else text


def _notify_doc_update(record_name):
    """db.set_value skips Document.notify_update(), so an open form never hears about the change.
    Sending Frappe's own `doc_update` event makes the open form reload (if it has no unsaved edits),
    so Status / Track Records refresh live without any client script."""
    modified = frappe.db.get_value(BULK_DT, record_name, "modified")
    frappe.publish_realtime(
        "doc_update",
        {"doctype": BULK_DT, "name": record_name, "modified": modified},
        doctype=BULK_DT,
        docname=record_name,
    )


def _publish_progress(record_name, user, **data):
    """Send to the requesting user (list view dialog) and to anyone with the record open."""
    payload = {"record": record_name, **data}
    frappe.publish_realtime(PROGRESS_EVENT, payload, user=user)
    frappe.publish_realtime(PROGRESS_EVENT, payload, doctype=BULK_DT, docname=record_name)
