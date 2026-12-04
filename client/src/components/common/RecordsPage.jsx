import { formatLeadNo } from "../../lib/formatLeadNo";
import { invalidateWorkspace } from "../../lib/invalidateWorkspace";
import { useState } from "react";
import { Link } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api, date, pkr, localISO, localInput } from "../../lib/api";
import { lostReasons, lostReasonLabel } from "../../lib/pipeline";
import VisitConflicts from "../visits/VisitConflicts";
import { FollowUpHistory } from "../leads/Protection";
import {
  followUpState,
  followUpStateLabel,
  followUpViews,
} from "../../lib/followups";
import {
  Button,
  Modal,
  RecordForm,
  ErrorBox,
  Loader,
  Table,
  Pagination,
  Badge,
  useToast,
} from "./UI";
// Update 095: when an edit moves a follow-up's time, why: the customer
// asked (checked against an answered call), or an internal reason. Kept in
// the follow-up's history; a postponement without a customer request does
// not reset how long a protected lead has been inactive.
function FollowUpChangeReason({ value, onChange }) {
  return (
    <fieldset className="followup-change-reason">
      <legend>Why is the follow-up time changing? *</legend>
      <label>
        <input
          type="radio"
          name="change_reason"
          value="customer_requested"
          checked={value.reason === "customer_requested"}
          onChange={() => onChange({ ...value, reason: "customer_requested" })}
        />
        The customer asked for a different time
      </label>
      <label>
        <input
          type="radio"
          name="change_reason"
          value="internal"
          checked={value.reason === "internal"}
          onChange={() => onChange({ ...value, reason: "internal" })}
        />
        Internal reason (my schedule, the office)
      </label>
      <label>
        Change note (optional)
        <textarea
          aria-label="Change note"
          rows="2"
          maxLength={500}
          value={value.note}
          onChange={(e) => onChange({ ...value, note: e.target.value })}
        />
      </label>
    </fieldset>
  );
}
export function ActivityForm({ entity, leadId, initial, onSave }) {
  const [change, setChange] = useState({ reason: "", note: "" });
  // An existing follow-up whose time is being edited.
  const editingFollowUp = entity === "followups" && !!initial?.id;
  const timeMoved = (value) =>
    editingFollowUp && !!value && value !== localInput(initial.due_at);
  const leads = useQuery({
    queryKey: ["lead-options"],
    queryFn: ({ signal }) => api("/leads?limit=100", { signal }),
    enabled: !leadId,
  });
  const properties = useQuery({
    queryKey: ["property-options"],
    queryFn: ({ signal }) => api("/properties?limit=100", { signal }),
    enabled: entity !== "followups",
  });
  const fields = [
    ...(!leadId
      ? [
          {
            key: "lead_id",
            label: "Lead (first 100; use lead detail for other leads)",
            required: true,
            options: (leads.data?.data || []).map((l) => ({
              value: l.id,
              label: `${formatLeadNo(l.lead_no)} · ${l.name}`,
            })),
          },
        ]
      : []),
    ...(entity !== "followups"
      ? [
          {
            key: "property_id",
            label: "Property",
            required: true,
            options: (properties.data?.data || []).map((p) => ({
              value: p.id,
              label: p.title,
            })),
          },
        ]
      : []),
    ...(entity === "deals"
      ? [
          {
            key: "stage",
            label: "Stage",
            required: true,
            options: ["discussion", "negotiation", "won", "lost"],
            default: "discussion",
          },
          {
            key: "expected_value",
            label: "Expected / closed value (PKR)",
            type: "number",
            required: true,
          },
          {
            key: "close_date",
            label: "Close date (required when won)",
            type: "date",
          },
          {
            key: "lost_reason",
            label: "Lost reason (required when lost)",
            options: lostReasons,
          },
          {
            key: "lost_note",
            label: "Lost note (max 500 characters)",
            type: "textarea",
          },
        ]
      : [
          {
            key: entity === "followups" ? "due_at" : "scheduled_at",
            label: "Date and time (Asia/Karachi)",
            type: "datetime-local",
            required: true,
          },
          {
            key: "status",
            label: "Status",
            required: true,
            default: entity === "followups" ? "pending" : "scheduled",
            options:
              entity === "followups"
                ? ["pending", "completed", "cancelled"]
                : ["scheduled", "completed", "cancelled", "no-show"],
          },
        ]),
    // A commitment carried over from an earlier assignment (update 061)
    // keeps that assignment's comments, which are not shown or changed.
    ...(initial?.carried_over
      ? []
      : [{ key: "notes", label: "Notes", type: "textarea" }]),
  ];
  const timekey = entity === "followups" ? "due_at" : "scheduled_at";
  return (
    <RecordForm
      fields={fields}
      initial={
        initial
          ? { ...initial, [timekey]: localInput(initial[timekey]) }
          : undefined
      }
      onSave={(data) => {
        const body = { ...data, lead_id: leadId || data.lead_id };
        if (timeMoved(data.due_at)) {
          if (!change.reason)
            throw new Error("Choose why the follow-up time is changing");
          body.change_reason = change.reason;
          if (change.note.trim()) body.change_note = change.note.trim();
        }
        if (entity === "deals") {
          body.close_date = data.close_date || null;
          if (data.stage === "won" && !body.close_date)
            throw new Error("Won deals require a close date");
          if (data.stage === "lost" && !data.lost_reason)
            throw new Error("Choose a lost reason");
          if ((data.lost_note || "").trim().length > 500)
            throw new Error("Use 500 characters or fewer for the lost note");
          body.lost_reason = data.stage === "lost" ? data.lost_reason : null;
          body.lost_note =
            data.stage === "lost" ? (data.lost_note || "").trim() : null;
        } else body[timekey] = localISO(data[timekey]);
        return onSave(body);
      }}
    >
      {entity === "visits"
        ? ({ values }) => (
            <VisitConflicts
              leadId={leadId || values.lead_id}
              at={values.scheduled_at}
              exclude={initial?.id}
            />
          )
        : editingFollowUp
          ? ({ values }) =>
              timeMoved(values.due_at) ? (
                <FollowUpChangeReason value={change} onChange={setChange} />
              ) : null
          : null}
    </RecordForm>
  );
}
// Leads whose latest call was marked Follow-up required but have no follow-up
// scheduled (for example calls logged before the call form could schedule
// one). The owner picks the date; nothing is guessed.
function UnscheduledFollowUps() {
  const qc = useQueryClient(),
    toast = useToast();
  const [lead, setLead] = useState(null);
  const q = useQuery({
    queryKey: ["followups", "unscheduled"],
    queryFn: ({ signal }) => api("/followups/unscheduled", { signal }),
  });
  if (!q.data?.count) return <ErrorBox error={q.error} />;
  return (
    <section className="panel" aria-labelledby="unscheduled-title">
      <div className="panel-heading">
        <div>
          <h2 id="unscheduled-title">Calls waiting for a follow-up date</h2>
          <p className="field-hint">
            These calls were marked Follow-up required but no follow-up was
            scheduled. Choose a date so they appear in your follow-ups.
          </p>
        </div>
      </div>
      <Table
        rows={q.data.data.map((r) => ({ ...r, id: r.lead_id }))}
        columns={[
          {
            key: "lead",
            label: "Lead",
            render: (r) => (
              <Link to={"/leads/" + r.lead_id}>
                {formatLeadNo(r.lead_no)} · {r.name}
              </Link>
            ),
          },
          {
            key: "called_at",
            label: "Call",
            render: (r) => date(r.called_at),
          },
          {
            key: "actions",
            label: "Actions",
            render: (r) => (
              <Button variant="secondary" onClick={() => setLead(r)}>
                Schedule follow-up
              </Button>
            ),
          },
        ]}
      />
      {lead && (
        <Modal
          title={`Schedule follow-up · ${formatLeadNo(lead.lead_no)}`}
          onClose={() => setLead(null)}
        >
          <ActivityForm
            entity="followups"
            leadId={lead.lead_id}
            onSave={async (data) => {
              await api("/followups", { method: "POST", body: data });
              invalidateWorkspace(qc);
              toast("Follow-up scheduled");
              setLead(null);
            }}
          />
        </Modal>
      )}
    </section>
  );
}
export default function RecordsPage({
  entity,
  title,
  description,
  viewSwitch = null,
}) {
  const [page, setPage] = useState(1),
    [view, setView] = useState(entity === "followups" ? "pending" : ""),
    [modal, setModal] = useState(null);
  const qc = useQueryClient(),
    toast = useToast();
  const params = new URLSearchParams({
    page,
    ...(view ? (entity === "followups" ? { view } : { status: view }) : {}),
    // Open follow-ups are listed soonest first, overdue at the top.
    ...(entity === "followups" &&
    ["pending", "overdue", "due", "upcoming"].includes(view)
      ? { sort: "due_at", direction: "asc" }
      : {}),
  });
  const q = useQuery({
    queryKey: [entity, params.toString()],
    queryFn: ({ signal }) => api("/" + entity + "?" + params, { signal }),
  });
  const columns = [
    {
      key: "lead_id",
      label: "Lead",
      render: (r) => (
        <Link to={"/leads/" + r.lead_id}>
          {formatLeadNo(r.leads?.lead_no)} · {r.leads?.name || "Open customer"}{" "}
          ↗
        </Link>
      ),
    },
    ...(entity === "deals"
      ? [
          {
            key: "stage",
            label: "Stage",
            render: (r) => <Badge value={r.stage} />,
          },
          {
            key: "expected_value",
            label: "Value",
            render: (r) => pkr(r.expected_value),
          },
          { key: "close_date", label: "Close date" },
          {
            key: "lost_reason",
            label: "Lost reason",
            render: (row) => lostReasonLabel(row.lost_reason),
          },
        ]
      : [
          {
            key: entity === "followups" ? "due_at" : "scheduled_at",
            label: entity === "followups" ? "Due" : "Scheduled",
            render: (r) => date(r.due_at || r.scheduled_at),
          },
          {
            key: "status",
            label: "Status",
            render: (r) => (
              <Badge
                value={
                  entity === "followups"
                    ? followUpStateLabel(followUpState(r))
                    : r.status
                }
              />
            ),
          },
        ]),
    {
      key: "notes",
      label: "Notes",
      render: (r) =>
        r.carried_over ? (
          <span className="carried-label">
            Carried over from an earlier assignment
          </span>
        ) : (
          r.notes
        ),
    },
    {
      key: "actions",
      label: "Actions",
      render: (r) => (
        <Button variant="secondary" onClick={() => setModal(r)}>
          Edit
        </Button>
      ),
    },
  ];
  return (
    <>
      <div className="page-heading">
        <div>
          <span className="eyebrow">PLAN YOUR NEXT MOVE</span>
          <h1>{title}</h1>
          <p>{description}</p>
        </div>
        <Button onClick={() => setModal({})}>
          + Add{" "}
          {entity === "followups"
            ? "follow-up"
            : entity === "visits"
              ? "visit"
              : "deal"}
        </Button>
      </div>
      {viewSwitch}
      {entity === "followups" && <UnscheduledFollowUps />}
      <section className="panel">
        {entity !== "deals" && (
          <div className="toolbar">
            <select
              aria-label="Filter records"
              value={view}
              onChange={(e) => {
                setView(e.target.value);
                setPage(1);
              }}
            >
              {entity === "followups" ? (
                followUpViews.map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))
              ) : (
                <>
                  <option value="">All records</option>
                  {["scheduled", "completed", "cancelled", "no-show"].map(
                    (v) => (
                      <option key={v}>{v}</option>
                    ),
                  )}
                </>
              )}
            </select>
          </div>
        )}
        <ErrorBox error={q.error} />
        {q.isPending ? (
          <Loader variant="table" />
        ) : (
          <>
            <Table
              showSerial
              page={page}
              count={q.data?.count}
              columns={columns}
              rows={q.data?.data || []}
            />
            <Pagination page={page} count={q.data?.count} onPage={setPage} />
          </>
        )}
      </section>
      {modal && (
        <Modal
          title={modal.id ? "Edit record" : "Create record"}
          onClose={() => setModal(null)}
        >
          <ActivityForm
            entity={entity}
            initial={modal.id ? modal : undefined}
            onSave={async (data) => {
              await api("/" + entity + (modal.id ? "/" + modal.id : ""), {
                method: modal.id ? "PATCH" : "POST",
                body: data,
              });
              invalidateWorkspace(qc);
              toast("Record saved");
              setModal(null);
            }}
          />
          {entity === "followups" && modal.id && (
            <FollowUpHistory id={modal.id} />
          )}
        </Modal>
      )}
    </>
  );
}
