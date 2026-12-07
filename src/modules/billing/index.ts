import type { JobDefinition } from "../../queue/job.js";
import type { WebhookHandler } from "../../webhooks/handler.js";
import { billingCloseJob } from "./job.js";

export const webhookHandlers: WebhookHandler[] = [];
export const jobs: JobDefinition<unknown>[] = [billingCloseJob as JobDefinition<unknown>];

export { BILLING_CLOSE_JOB, billingCloseJob } from "./job.js";
export { billingTeamSnapshot, recordBillingCalls, UNATTRIBUTED } from "./ledger.js";
export { billingPriceInfo, recordGenerationSpend } from "./record.js";
export {
  type BillingStatement,
  BillingStatementError,
  type BillingStatementLine,
  closeEligibleBillingPeriods,
  createBillingAdjustment,
  getBillingStatement,
} from "./statement.js";
export {
  archiveBillingTeam,
  BillingTeamError,
  type BillingTeamView,
  createBillingTeam,
  listBillingTeams,
  renameBillingTeam,
  setBillingTeamRepository,
} from "./teams.js";
