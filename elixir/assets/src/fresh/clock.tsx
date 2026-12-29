import { createContext, useContext } from "react";

import { span } from "./model";

// The time the board shows. It moves with every read and every minute, while most rows stay as they were, so whatever
// tells the time takes it from here instead of having its row drawn again.
export const AtContext = createContext(0);
export const useAt = () => useContext(AtContext);

// How long ago something was, or how long it has lasted.
export function Since({ from }: { from: number }) {
  return span(useAt() - from);
}
