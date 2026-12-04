// Update 095: the protected Lead pipeline. A lead joins an agent's protected
// pipeline only when the agent adds it after a conversation with one of
// these outcomes, and the database finds the evidence (a note, follow-up,
// deal or site visit). There is no limit on how many leads are protected.
export const pipelineOutcomes = [
  "Interested",
  "Follow-up required",
  "Deal discussion",
  "Site visit scheduled",
];
export const protectionPromise =
  "This lead will remain with you and will not be transferred automatically while protected. You are still responsible for following up.";
// The categories, in the database's names, with their labels.
export const protectionCategories = [
  ["interested", "Interested"],
  ["follow_up", "Follow-up required"],
  ["deal_discussion", "Deal discussion"],
  ["site_visit", "Site visit scheduled"],
];
export const categoryLabel = (value) =>
  protectionCategories.find(([v]) => v === value)?.[1] || value;
export const protectionStates = {
  active: "In My Lead Pipeline · Protected",
  attention: "Inactive Protected Lead — Attention Required",
  review: "Needs Review",
};
// Short state labels for tables and filters.
export const protectionStateShort = {
  active: "In My Lead Pipeline · Protected",
  attention: "Attention required",
  review: "Needs review",
};
// What the monitoring noticed about one protected lead.
export const protectionFlags = {
  inactive_7: "No activity for 7 working days",
  inactive_14: "No activity for 14 working days",
  followup_overdue: "Follow-up overdue",
  followup_missed: "Follow-up more than 6 working days overdue",
  outcome_changed: "A later conversation was not a pipeline outcome",
  postponed_often: "Follow-up postponed more than 3 times",
  extended_often: "Review extended 3 times or more",
  short_call: "Protected after a call shorter than 30 seconds",
  repeated_protection: "Protected 3 times or more in 30 days",
  visit_unresolved: "Site visit date passed without a result",
};
// Patterns across one agent's protected leads: warnings to look at, never
// an action.
export const protectionPatterns = {
  mostly_inactive: "Most protected leads inactive",
  many_overdue: "Many follow-ups overdue",
  frequent_rescheduling: "Frequent rescheduling without a customer request",
  short_calls: "Several leads protected after very short calls",
  postponed_often: "Follow-ups postponed repeatedly",
  extended_often: "Reviews extended repeatedly",
  repeated_protection: "The same lead protected again and again",
};
export const followUpEvents = {
  created: "Scheduled",
  rescheduled: "Time changed",
  completed: "Completed",
  cancelled: "Cancelled",
  reopened: "Reopened",
  reassigned: "Moved to another agent",
  updated: "Updated",
};
export const followUpReasons = {
  customer_requested: "Customer asked",
  internal: "Internal postponement",
  not_given: "No reason given",
  system: "By the CRM",
};
export const protectionActions = {
  protected: "Added to the pipeline",
  updated: "Category updated",
  kept: "Kept after review",
  extended: "Review date extended",
  released: "Released by an administrator",
  withdrawn: "Taken out by the agent",
  ended: "Ended",
};
export const protectionEndReasons = {
  released: "released by an administrator",
  withdrawn: "taken out by the agent",
  owner_changed: "the lead moved to another agent",
  lead_deleted: "the lead was deleted",
  won: "the lead was won",
  lost: "the lead was lost",
  do_not_contact: "the customer asked not to be contacted",
};
