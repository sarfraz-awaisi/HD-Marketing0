import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../lib/api";
import { invalidateWorkspace } from "../../lib/invalidateWorkspace";
import { Button, ErrorBox, Modal, useToast } from "../common/UI";
// Update 096: when an employee has left or been disabled, administrators
// move the Do Not Contact records they still hold to an active agent, with
// a reason and the word TRANSFER. Records only: the customers stay blocked
// (numbers hidden, calls refused) and no follow-up or first-call deadline
// comes with them. Ordinary assignment keeps refusing these leads.
export function DncCustody() {
  const [open, setOpen] = useState(false);
  const q = useQuery({
    queryKey: ["dnc-custody"],
    queryFn: ({ signal }) => api("/dnc-custody", { signal }),
  });
  const former = q.data?.former || [];
  if (!former.length) return null;
  return (
    <>
      <p className="pipeline-hint" role="status">
        {former.length === 1
          ? `${former[0].name} has left but still holds ${former[0].records} Do Not Contact records.`
          : `${former.length} former employees still hold Do Not Contact records.`}{" "}
        <Button type="button" variant="secondary" onClick={() => setOpen(true)}>
          Move former employee&apos;s records
        </Button>
      </p>
      {open && <CustodyDialog data={q.data} onClose={() => setOpen(false)} />}
    </>
  );
}

function CustodyDialog({ data, onClose }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [form, setForm] = useState({
    from_agent: data.former[0].id,
    to_agent: "",
    reason: "",
    confirm: "",
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const set = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.value }));
  const records = data.former.find((f) => f.id === form.from_agent)?.records ?? 0;
  async function submit(e) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const done = await api("/dnc-custody/transfer", { method: "POST", body: form });
      invalidateWorkspace(qc);
      qc.invalidateQueries({ queryKey: ["dnc-custody"] });
      toast(`${done.transferred} Do Not Contact records moved. They stay blocked.`);
      onClose();
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal
      title="Move a former employee's Do Not Contact records"
      onClose={busy ? () => {} : onClose}
    >
      <form className="form-grid" onSubmit={submit}>
        <p className="field-hint">
          Records only. The customers stay blocked: their numbers stay hidden,
          calls cannot be logged, and no follow-up or first-call deadline comes
          with them. Every record moved is kept in the audit history.
        </p>
        <label>
          Former employee
          <select required value={form.from_agent} onChange={set("from_agent")} disabled={busy}>
            {data.former.map((f) => (
              <option key={f.id} value={f.id}>
                {f.name} ({f.records} records)
              </option>
            ))}
          </select>
        </label>
        <label>
          Keep the records with
          <select required value={form.to_agent} onChange={set("to_agent")} disabled={busy}>
            <option value="">Choose an active agent</option>
            {data.receivers.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          Reason
          <textarea
            required
            minLength={10}
            maxLength={500}
            value={form.reason}
            onChange={set("reason")}
            disabled={busy}
          />
        </label>
        <label>
          Type TRANSFER to confirm
          <input
            required
            autoComplete="off"
            value={form.confirm}
            onChange={set("confirm")}
            disabled={busy}
          />
        </label>
        {error && <ErrorBox error={error} />}
        <Button
          type="submit"
          disabled={
            busy ||
            !form.to_agent ||
            form.reason.trim().length < 10 ||
            form.confirm !== "TRANSFER"
          }
        >
          Move {records} records
        </Button>
      </form>
    </Modal>
  );
}
