import { useEffect, useState } from "react";
import { usePhone } from "./useMediaQuery";
// On a phone an agent works down a lead list, calling one lead after
// another. Saving a call refreshes the list, and the new activity sorts the
// called lead to the top (or out of a filter such as New Leads), so the page
// jumped back to the top and the agent lost their place.
//
// From the moment the agent taps Call, the list keeps the order it had:
// leads still on the page show their fresh details in their old place, a
// called lead that left the page stays where it was with its saved call,
// and a lead that newly belongs on the page is added at the end. Changing
// the page, a filter or the search, or leaving the page, shows the list in
// its normal order again. Wider screens are unchanged.
export function useSteadyRows(rows, listKey) {
  const phone = usePhone();
  const [held, setHeld] = useState(null);
  // Another page, filter or search: let go of the old order.
  useEffect(() => {
    setHeld((current) => (current && current.key !== listKey ? null : current));
  }, [listKey]);
  const active = phone && rows && held?.key === listKey;
  function hold() {
    if (!phone || !rows) return;
    setHeld((current) =>
      current?.key === listKey
        ? current
        : { key: listKey, ids: rows.map((row) => row.id), saved: {} },
    );
  }
  // The call the agent just saved, for when the lead leaves the page.
  function remember(lead, call) {
    if (!phone) return;
    setHeld((current) =>
      current?.key === listKey
        ? {
            ...current,
            saved: { ...current.saved, [lead.id]: withCall(lead, call) },
          }
        : current,
    );
  }
  if (!active) return { rows, hold, remember };
  const fresh = new Map(rows.map((row) => [row.id, row]));
  const kept = new Set(held.ids);
  return {
    rows: [
      ...held.ids.map((id) => fresh.get(id) || held.saved[id]).filter(Boolean),
      ...rows.filter((row) => !kept.has(row.id)),
    ],
    hold,
    remember,
  };
}
// The lead as the list shows it once the saved call is its latest one.
function withCall(lead, call) {
  if (!call?.started_at) return lead;
  return {
    ...lead,
    first_call_at: lead.first_call_at || call.started_at,
    last_call_at: call.started_at,
    last_call_outcome: call.outcome ?? lead.last_call_outcome,
    last_call_connected: Boolean(call.answered),
    last_call_earlier: false,
    // The Lead pipeline shows the latest answered call.
    ...(call.answered && {
      last_contact_at: call.started_at,
      last_contact_outcome: call.outcome ?? lead.last_contact_outcome,
      answered_by: null,
    }),
  };
}
