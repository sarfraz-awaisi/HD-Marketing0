// Update 100: with the receiving limits on, the database refuses to give a
// lead to an agent who cannot receive it now (HC409), naming the agent and
// why in plain words. Every route passes that message on as 409, never a
// generic failure. Returns the error to throw, or null.
export function receivingRefusal(error) {
  return error?.code === "HC409"
    ? Object.assign(new Error(error.message), { status: 409 })
    : null;
}
