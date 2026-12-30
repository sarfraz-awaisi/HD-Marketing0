// Owner rule (update 114): a disabled account shows only on the Accounts page,
// where an administrator can enable it again. Every other list, filter, picker
// and report row in the CRM shows active accounts only.
export const activeOnly = (list) =>
  Array.isArray(list) ? list.filter((x) => x && x.active !== false) : [];
