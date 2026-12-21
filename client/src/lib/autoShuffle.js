// Auto Shuffle's words for its rules, reasons and states (updates 096 to
// 101), shared by the page and its Live sections.
export const ruleLabels = {
  never_worked: "Never worked",
  interested: "Interested, no contact",
  missed_followup: "Missed follow-up",
  low_priority: "Busy / Number off / No answer",
  not_interested: "Not interested, heard by fewer than 3 agents",
  protected_inactive: "Protected, no customer contact",
};
export const reasonLabels = {
  do_not_contact: "Do Not Contact",
  protected: "Protected lead",
  cooldown: "Moved recently (cooldown)",
  max_rotations: "Rotation limit reached",
  no_eligible_receiver: "No eligible receiving agent",
  agent_inactive: "Current agent no longer active",
  recent_contact: "Customer spoken to recently",
  daily_limit: "Daily limit reached (waits for a later day)",
  kept: "Kept with its agent by an administrator",
  shift_ending:
    "Receiving agents' shifts end too soon today (waits for a later run)",
};
export const reviewLabels = {
  followup_missing: "Follow-up required, no follow-up booked ahead",
  visit_missing: "Site visit scheduled, no visit booked or completed",
  deal_missing: "Deal discussion, no open deal",
  deal_stale: "Open deal, no recent contact",
  high_exposure: "High contact exposure",
  no_safe_receiver: "No safe receiving agent",
  followup_unverified: "Follow-up ahead the customer did not agree to",
  commitment_unsupported: "Visit booked without an answered call",
  commitment_postponed: "Commitment moved 3 or more times",
  commitment_distant: "Commitment more than 30 days ahead",
  visit_unresolved: "Visit date passed, still marked scheduled",
};
// Update 101: why a lead closed from the review list is lost (012).
export const lostReasons = {
  not_interested: "Not interested",
  wrong_number: "Wrong number",
  no_response: "No response",
  bought_elsewhere: "Bought elsewhere",
  price: "Price",
  location: "Location",
  budget: "Budget",
  other: "Other",
};
// The lost reason that fits the review reasons of the chosen leads, chosen
// first: only when every one of them is Wrong number, or every one is Not
// interested. Otherwise none: the administrator chooses (a lead for review
// is not lost because it is listed).
export const lostReasonFor = (reasons) => {
  const all = [...new Set(reasons)];
  if (all.length !== 1) return "";
  return all[0] === "Wrong number"
    ? "wrong_number"
    : all[0] === "Not interested"
      ? "not_interested"
      : "";
};
