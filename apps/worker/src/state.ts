/** The lead pipeline as one explicit state machine. The dashboard mirrors it in lib/stages.ts. */
import { HttpError } from "./errors.ts";

export const TRANSITIONS = {
  research: ["new", "enriched", "researched", "scored"],
  score: ["researched", "scored"],
  draft: ["scored", "outreach_drafted"],
  approve: ["outreach_drafted"],
  reject: ["outreach_drafted"],
} as const;

export type Action = keyof typeof TRANSITIONS;

export const RESULT_STAGE: Record<Action, string> = {
  research: "researched",
  score: "scored",
  draft: "outreach_drafted",
  approve: "outreach_sent",
  reject: "scored",
};

const allows = (action: Action, stage: string) => (TRANSITIONS[action] as readonly string[]).includes(stage);

export function allowedActions(stage: string, doNotContact = false): Action[] {
  if (doNotContact) return [];
  return (Object.keys(TRANSITIONS) as Action[]).filter((a) => allows(a, stage));
}

export function requireTransition(lead: { stage: string; do_not_contact?: boolean }, action: Action): void {
  if (lead.do_not_contact) {
    throw new HttpError(400, "This lead has opted out of communication (Do Not Contact).");
  }
  if (!allows(action, lead.stage)) {
    throw new HttpError(409, `Can't ${action} a lead in stage '${lead.stage}'.`);
  }
}
