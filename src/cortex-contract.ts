import type { z } from "zod";
import type {
  AskCard,
  AskFields,
  AskKind,
  MailHeaders,
  MailInvitation,
  MailLink,
  MailDraftCommandRequestSchema,
  MailDetailCommandRequestSchema,
  MailDetailCommandResultSchema,
  MailInvitationReplyCommandRequestSchema,
  MailLocateCommandRequestSchema,
  MailMoveCommandRequestSchema,
  MailReportCommandRequestSchema,
  MailRestoreCommandRequestSchema,
  SourceEvent,
  SourceMail,
  SourceSent,
  SourceTodo,
  WriterRequest,
} from "@the-metafactory/cortex/desk-sdk";

export {
  MailDetailCommandRequestSchema,
  MailDetailCommandResultSchema,
  MailDraftCommandRequestSchema,
  MailInvitationReplyCommandRequestSchema,
  MailLocateCommandRequestSchema,
  MailLocateCommandResultSchema,
  MailMoveCommandRequestSchema,
  MailMoveCommandResultSchema,
  MailReportCommandRequestSchema,
  MailRestoreCommandRequestSchema,
  SourceCheckRequestSchema,
  SourceEventSchema,
  SourceMailSchema,
  SourceOutputSchema,
  SourceTodoSchema,
  WriterAnswer,
} from "@the-metafactory/cortex/desk-sdk";
export type { AskCard, AskFields, AskKind, ParserRequest, SourceCheckRequest, WriterRequest } from "@the-metafactory/cortex/desk-sdk";

export type DeskSourceEvent = SourceEvent;
export type DeskSourceMail = SourceMail;
export type DeskSourceSentMail = SourceSent;
export type DeskSourceTodo = SourceTodo;
export type DeskMailHeaders = MailHeaders;
export type DeskMailInvitation = MailInvitation;
export type DeskMailLink = MailLink;
export type DeskPartStat = NonNullable<MailInvitation["attendee"]>["status"];
export type DeskAuthVerdict = NonNullable<NonNullable<MailHeaders["authResults"]>["spf"]>;
export type DeskMailAddress = SourceSent["from"];
export type DeskSentReply = NonNullable<SourceSent["replies"]>[number];

export type DeskWriteRequest = AskCard;
export type DeskWriteInput = WriterRequest;
export type DeskWriteKind = Exclude<AskKind, "conversation">;
export type DeskCalendarFields = AskFields["calendar"];
export type DeskTaskFields = AskFields["task"];
export type DeskGoalFields = AskFields["goal"];

export type DeskMoveTarget = z.infer<typeof MailMoveCommandRequestSchema>["target"];
export type DeskMailMoveRequest = z.infer<typeof MailMoveCommandRequestSchema>;
export type DeskMailRestoreRequest = z.infer<typeof MailRestoreCommandRequestSchema>;
export type DeskMailLocateRequest = z.infer<typeof MailLocateCommandRequestSchema>;
export type DeskMailDraftRequest = z.infer<typeof MailDraftCommandRequestSchema>;
export type DeskMailDetailRequest = z.infer<typeof MailDetailCommandRequestSchema>;
export type DeskMailDetailResult = z.output<typeof MailDetailCommandResultSchema>;
export type DeskMailReportRequest = z.infer<typeof MailReportCommandRequestSchema> & { to: string };
export type DeskInviteReplyRequest = z.infer<typeof MailInvitationReplyCommandRequestSchema>;
