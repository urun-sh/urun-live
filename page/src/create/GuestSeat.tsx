"use client";

import { useEffect, useState } from "react";

import type { GuestSeatState } from "../callHost";

/** How long the copy button says it copied. */
const COPIED_MS = 2_000;

/**
 * The owner's line in the Create strip for the second seat: the Invite button, then the open
 * invite's link to copy, who is asking, or who is in and what they may do.
 */
export function GuestRow(props: { guest: GuestSeatState; onInvite: () => void; onRemove: () => void }) {
  const { guest } = props;
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), COPIED_MS);
    return () => clearTimeout(timer);
  }, [copied]);

  const copy = async (link: string) => {
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
    } catch {
      // No clipboard (a plain-http origin): the link is put up to copy by hand.
      window.prompt("Copy the invite link", link);
    }
  };
  return (
    <div className="oc-create-clip oc-guest" role="group" aria-label="Guest">
      {guest.seat === "none" ? (
        <>
          <button type="button" onClick={props.onInvite}>
            Invite
          </button>
          <span>One other person can join</span>
        </>
      ) : guest.seat === "invited" ? (
        <>
          <button type="button" onClick={() => void copy(guest.link ?? "")}>
            {copied ? "Copied" : "Copy invite link"}
          </button>
          <button type="button" onClick={props.onRemove}>
            Cancel
          </button>
          <span>{guest.remote ? "One person you trust" : "This computer only"}</span>
        </>
      ) : (
        <>
          <b>{guest.name}</b>
          {guest.seat === "joined" ? (
            <button type="button" className="oc-create-delete" onClick={props.onRemove}>
              Remove
            </button>
          ) : null}
          <span>{guest.seat === "waiting" ? "is asking to join" : guest.steer ? "can edit and chat" : "is watching"}</span>
        </>
      )}
    </div>
  );
}

/**
 * Someone holding the invite link asks to join. Nothing of the call reaches them until the owner
 * lets them in here.
 */
export function KnockCard(props: { guest: GuestSeatState; botName: string; onAdmit: (steer: boolean) => void; onDeny: () => void }) {
  const { guest } = props;
  return (
    <div className="oc-knock" role="alertdialog" aria-labelledby="oc-knock-title" aria-describedby="oc-knock-what">
      <div>
        <p className="oc-confirm-summary" id="oc-knock-title">
          {guest.name} wants to join
        </p>
        <p className="oc-knock-who">
          {guest.login ? `Signed in to Tailscale as ${guest.login}` : "They typed this name themselves"}
        </p>
      </div>
      <p id="oc-knock-what">
        They get the program, video, chat and captions. <b>Let in</b> also lets them edit, export and write in the chat.{" "}
        {props.botName} reads a message of theirs only when you send it.
      </p>
      <div className="oc-knock-actions">
        <button type="button" onClick={() => props.onAdmit(true)}>
          Let in
        </button>
        <button type="button" onClick={() => props.onAdmit(false)}>
          Watch only
        </button>
        <button type="button" onClick={props.onDeny}>
          Deny
        </button>
      </div>
    </div>
  );
}
