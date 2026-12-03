"use client";

import { createContext, useActionState, useContext } from "react";
import { useFormStatus } from "react-dom";
import type { ActionState } from "@/app/actions/types";
import { Button } from "@/components/ui";
import { cn } from "@/lib/utils";

type Action = (state: ActionState, formData: FormData) => Promise<ActionState>;

const StateContext = createContext<ActionState>(null);

/**
 * A form bound to a server action that shows the action's message. Server pages pass plain children
 * (functions cannot cross from server to client components); use <SubmitButton> for the pending state
 * and <FieldError name="…"> for per-field messages.
 */
export function ActionForm({ action, children, className, hideSuccess = false, id }: {
  action: Action; className?: string; hideSuccess?: boolean; children: React.ReactNode;
  /** Lets inputs elsewhere on the page join this form with form="<id>" (e.g. tick boxes in a list). */
  id?: string;
}) {
  const [state, formAction] = useActionState(action, null);
  return (
    <StateContext.Provider value={state}>
      <form id={id} action={formAction} className={className}>
        {children}
        {state?.message && !(hideSuccess && state.ok) && (
          <p role="status" className={cn("basis-full text-xs", state.ok ? "text-success" : "text-error")}>{state.message}</p>
        )}
      </form>
    </StateContext.Provider>
  );
}

export function SubmitButton({ children, pendingText, ...props }: React.ComponentProps<typeof Button> & { pendingText?: string }) {
  const { pending } = useFormStatus();
  return <Button type="submit" disabled={pending || props.disabled} {...props}>{pending && pendingText ? pendingText : children}</Button>;
}

export function FieldError({ name }: { name: string }) {
  const state = useContext(StateContext);
  const msg = state?.fieldErrors?.[name];
  return msg ? <p className="mt-1 text-xs text-error">{msg}</p> : null;
}
