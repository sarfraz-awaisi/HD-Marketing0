// What each number in a Claude report counts. The team metrics use the
// exact words of the CRM's Team performance page (client
// src/lib/teamReport.js; a test keeps the two the same).
export const teamMetrics = {
  received: [
    "Leads received",
    "Different leads given to the agent in this period, new or from another agent. A lead given to them more than once counts once.",
  ],
  received_first_time: [
    "New",
    "Leads received that no other agent had before.",
  ],
  received_reassigned: [
    "From another agent",
    "Leads received that another agent had before.",
  ],
  moved_away: [
    "Moved away",
    "Different leads moved from the agent to another agent in this period. A lead moved back to the administrators, or deleted, is not counted.",
  ],
  calls: [
    "Total calls",
    "Recorded calls: every call the agent saved themselves, by when it started. An administrator's calls on their leads are not counted.",
  ],
  followup_leads: [
    "Follow-ups",
    "Leads whose latest call in the agent's assignment ended Follow-up required, at the end of the period (now, for a period still running). Each lead once, for the agent who had it then.",
  ],
  worked_minutes: [
    "Time",
    "Worked time from attendance: check-in to check-out of each checked-out day. A day without a checkout adds nothing.",
  ],
  answered: ["Answered", "Calls the agent recorded that were answered."],
  not_answered: [
    "Not answered",
    "Calls the agent recorded that did not connect.",
  ],
  leads_called: ["Leads called", "Different leads the agent called."],
  leads_answered: ["Leads answered", "Different leads the agent spoke to."],
  interested: ["Interested", "The agent's calls with the outcome Interested."],
  not_interested: [
    "Not interested",
    "The agent's calls with the outcome Not interested.",
  ],
  followup_required: [
    "Follow-up required",
    "The agent's calls with the outcome Follow-up required.",
  ],
  admin_calls: [
    "Admin calls",
    "Calls an administrator recorded on the agent's leads. They never count as the agent's own.",
  ],
  first_calls: [
    "First calls",
    "The agent's own first call on a lead assigned to them.",
  ],
  on_time: ["On time", "First calls made by the lead's deadline."],
  deadlines_missed: [
    "Deadlines missed",
    "First-call deadlines in this period that passed while the agent had the lead, with no call from them by then.",
  ],
  followups_created: ["Follow-ups created", "Follow-ups the agent created."],
  followups_completed: [
    "Follow-ups completed",
    "The agent's follow-ups completed in this period.",
  ],
  notes: ["Notes", "Notes the agent wrote."],
  waiting_now: [
    "Waiting for first call",
    "Now: the agent's leads whose first-call deadline is still ahead.",
  ],
  missed_now: [
    "Missed first call",
    "Now: deadline passed with no call from the agent in this assignment.",
  ],
  not_connected_now: [
    "Not connected",
    "Now: deadline passed and no answered call in this assignment, from anyone.",
  ],
  followups_overdue_now: [
    "Overdue follow-ups",
    "Now: the agent's pending follow-ups past their time.",
  ],
};

// "label: meaning" for the metrics a report shows.
export const define = (...keys) =>
  Object.fromEntries(
    keys.flatMap((k) =>
      teamMetrics[k] ? [[k, `${teamMetrics[k][0]}: ${teamMetrics[k][1]}`]] : [],
    ),
  );

// The dashboard and Reports summary (client src/lib/reportDrilldown.js).
export const summaryMetrics = {
  total_leads:
    "All leads: Every lead that matches the agent and source filters, whenever it was created.",
  leads: "Leads created: Leads created in this range.",
  today_completed_calls:
    "Calls completed today: Calls completed today (Pakistan time), whatever range is chosen.",
  completed_calls:
    "Completed calls: Calls completed in this range, by the time they ended.",
  completed_visits:
    "Completed visits: Site visits completed, by their scheduled time in this range.",
  won_deals: "Won deals: Won deals closed in this range, by close date.",
  revenue:
    "Won revenue: The won deals closed in this range; revenue adds up their value.",
  due_followups:
    "Follow-ups due: Pending follow-ups due from the start of today until 24 hours from now.",
  overdue_followups:
    "Overdue follow-ups: Pending follow-ups past their due time.",
  scheduled_visits: "Upcoming visits: Scheduled site visits from now on.",
  first_calls:
    "First calls: First calls made in this range, one for each assignment.",
  on_time_first_calls:
    "On-time first calls: First calls made in this range before their deadline.",
  first_calls_with_deadline:
    "First calls with a deadline: First calls made in this range that had a deadline, on time or late.",
  avg_first_call_minutes:
    "First-call speed: First calls made in this range; the average counts working minutes from assignment to call.",
  missed_in_period:
    "First-call deadlines missed: Assignments whose first-call deadline was missed in this range.",
  uncalled_leads:
    "Waiting for a first call: Leads not called yet whose first-call deadline has not passed.",
  missed_first_calls:
    "Missed first calls: Leads not called yet whose first-call deadline has passed.",
  leads_contacted:
    "Contacted leads: Leads with at least one call started in this range, each counted once.",
  followups_completed:
    "Completed follow-ups: Follow-ups completed in this range.",
  active_agents: "Active agents: This counts active agent accounts, not leads.",
  open_by_status:
    "Open leads by status: every lead not Won or Lost, by its current stage (now, whatever the range).",
  by_source: "Leads created in this range, by source.",
};
// The Reports page's Agents table (report_agents).
export const agentReportMetrics = {
  won_deals: "Won deals: This agent's won deals closed in this range.",
  revenue_pkr:
    "Won revenue: This agent's won deals closed in this range; revenue adds up their value.",
  visits_completed:
    "Visits done: Site visits by this agent completed in this range.",
  talk_minutes:
    "Talk time: This agent's answered calls in this range; talk time adds up their length.",
};
export const funnelWords = {
  total: "All leads: Leads created in this range.",
  stages:
    "Each stage: Leads created in this range that reached the stage or a later one at any time, even if they have since moved back or been lost.",
  lost: "Lost leads: Leads created in this range that are now lost.",
  lost_report:
    "Lost by reason, source and agent: Leads marked lost in this range; by agent means the agent they are assigned to now.",
  sources:
    "By source: leads from the source created in this range; contacted = had a call at any time; visited = a completed site visit; won/lost = their status now; revenue = their won deals' value.",
};

export const extra = {
  answer_rate_percent:
    "Answered calls as a share of the agent's recorded calls in the period.",
  on_time_percent:
    "First calls made by the deadline, as a share of first calls with a deadline.",
  historical_vs_now:
    "Numbers for the period count what happened between its first and last day. Fields ending in _now describe the present moment, whatever the period.",
  first_calls_vs_answered:
    "A first call is the agent's own first attempt on a newly received lead (answered or not). Answered calls are any calls that connected with the customer.",
  planned_vs_moved:
    "Auto Shuffle runs in Shadow mode plan moves without moving anything (planned). Live runs move leads (moved); skipped are planned moves that were not made, with a reason.",
  temperature:
    "Hot, Warm or Cold: the agent's latest rating of how likely the customer is to buy; none = not rated.",
};
