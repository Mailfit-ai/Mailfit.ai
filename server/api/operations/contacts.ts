import { z } from "zod";
import { API, CONTACT_STATUSES } from "../../../shared/config.js";
import { deleteContact, getContact, listContacts, upsertContacts } from "../contacts.js";
import { NO_COST, PAGE_RETURNS, attrValue, email, page } from "./common.js";
import type { Operation } from "./types.js";

// Public API operations: contacts of the workspace.

export const CONTACT_OPERATIONS: Operation[] = [
  {
    id: "listContacts",
    method: "GET",
    path: "/v1/contacts",
    scope: "lecture",
    tag: "Contacts",
    summary: "Audience contacts, sorted by email, with their attributes, status and any exclusion.",
    returns: `${PAGE_RETURNS} Each contact: { email, attributes, status, excluded }. Also total.`,
    cost: NO_COST,
    query: z.object({
      q: z.string().max(200).optional().describe("Text contained in the email address"),
      status: z.enum(CONTACT_STATUSES).optional().describe("Address book status"),
      ...page,
    }),
    run: (ctx, i) => listContacts(ctx, i.query),
  },
  {
    id: "getContact",
    method: "GET",
    path: "/v1/contacts/:email",
    scope: "lecture",
    tag: "Contacts",
    summary: "One contact: attributes, status, exclusion and graph traits.",
    returns: "{ email, attributes, status, excluded, graph }",
    cost: NO_COST,
    params: z.object({ email: email.describe("Email address (URL-encoded)") }),
    run: (ctx, i) => getContact(ctx, i.params.email),
  },
  {
    id: "upsertContacts",
    method: "POST",
    path: "/v1/contacts",
    scope: "ecriture",
    tag: "Contacts",
    summary: `Creates or updates up to ${API.contactsPerRequest} contacts.`,
    description:
      "An attribute set to null is removed. subscribe: true also adds them to the address book as subscribed (never someone who unsubscribed, bounced or complained).",
    returns: "{ created, updated, subscribed, invalid }",
    cost: NO_COST,
    idempotency: "optional",
    bodyLimit: API.bodyBytes,
    body: z.object({
      contacts: z
        .array(
          z.object({
            email,
            attributes: z.record(z.string().max(64), attrValue).optional().describe("Attributes (string, number, boolean or null to remove)"),
          }),
        )
        .min(1)
        .max(API.contactsPerRequest),
      subscribe: z.boolean().optional().describe("Add them to the address book as subscribed"),
    }),
    run: (ctx, i) => upsertContacts(ctx, i.body),
  },
  {
    id: "deleteContact",
    method: "DELETE",
    path: "/v1/contacts/:email",
    scope: "ecriture",
    tag: "Contacts",
    summary: "Permanently erases a person (GDPR request).",
    description: "An unsubscribe stays in the exclusions, so the address never receives anything again.",
    returns: "{ erased: true, email }",
    cost: NO_COST,
    params: z.object({ email: email.describe("Email address (URL-encoded)") }),
    run: (ctx, i) => deleteContact(ctx, i.params.email),
  },
];
