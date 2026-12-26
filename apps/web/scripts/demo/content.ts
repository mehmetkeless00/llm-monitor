/** Synthetic prompts and evaluation cases for the demo workspace. */
import type { PromptMessage } from "../../src/server/db/schema";
import type { Scenario } from "./telemetry";

export const PROJECTS: { scenario: Scenario; name: string; description: string; perDay: number; budget: number | null }[] = [
  { scenario: "rag", name: "Help center search", description: "RAG application answering questions from help-center articles.", perDay: 55, budget: 25 },
  { scenario: "support", name: "Support chatbot", description: "Customer support assistant that sorts messages and drafts replies.", perDay: 45, budget: 12 },
  { scenario: "coding", name: "Coding assistant", description: "Agent that reads files, edits code and runs tests.", perDay: 14, budget: 40 },
  { scenario: "agents", name: "Research team", description: "Multi-agent workflow: planner, researcher, fact-checker and writer.", perDay: 7, budget: null },
  { scenario: "summaries", name: "Document summaries", description: "Batch summaries of long documents, partly on a local model.", perDay: 16, budget: 5 },
];

const system = (content: string): PromptMessage => ({ role: "system", content });
const user = (content: string): PromptMessage => ({ role: "user", content });

export const PROMPTS: Record<Scenario, { name: string; description: string; tags: string[]; versions: { note: string; messages: PromptMessage[] }[]; draft?: { note: string; messages: PromptMessage[] } }> = {
  rag: {
    name: "Grounded answer",
    description: "Answers a question using only the retrieved passages.",
    tags: ["rag", "production"],
    versions: [
      { note: "First version", messages: [system("Answer the question using the passages."), user("Passages:\n{{passages}}\n\nQuestion: {{question}}")] },
      { note: "Refuse when the passages do not help", messages: [system("Answer the question using only the passages.\nIf they do not contain the answer, say that you do not know."), user("Passages:\n{{passages}}\n\nQuestion: {{question}}")] },
    ],
    draft: { note: "Try citing sources", messages: [system("Answer the question using only the passages.\nIf they do not contain the answer, say that you do not know.\nName the passage you used in brackets."), user("Passages:\n{{passages}}\n\nQuestion: {{question}}")] },
  },
  support: {
    name: "Support reply",
    description: "Drafts a short reply to a customer.",
    tags: ["chat", "production"],
    versions: [
      { note: "First version", messages: [system("You are a support agent for {{company}}."), user("{{message}}")] },
      { note: "Shorter and kinder", messages: [system("You are a support agent for {{company}}.\nBe brief and kind. Never promise a refund."), user("Plan: {{plan}}\n\n{{message}}")] },
    ],
  },
  coding: { name: "Coding task", description: "System prompt of the coding agent.", tags: ["agent"], versions: [{ note: "First version", messages: [system("You edit code in {{language}}. Run the tests before you finish."), user("{{task}}")] }] },
  agents: { name: "Briefing writer", description: "Combines findings into a briefing.", tags: ["agent"], versions: [{ note: "First version", messages: [system("Write a one-page briefing from the findings."), user("Topic: {{topic}}\n\n{{findings}}")] }] },
  summaries: { name: "Merge summaries", description: "Merges partial summaries.", tags: ["batch"], versions: [{ note: "First version", messages: [user("Merge these partial summaries of {{title}} into one paragraph:\n{{parts}}")] }] },
};

type Case = { input: Record<string, string>; expected: string; answers: [string, string, string] };

/** Each case has three made-up answers, one per compared model. Some are wrong on purpose. */
export const QA_CASES: Case[] = [
  { input: { question: "How many days do I have to return an item?" }, expected: "30 days", answers: ["You have 30 days from delivery.", "Returns are accepted within 30 days.", "You can return items within 14 days."] },
  { input: { question: "Which plans include single sign-on?" }, expected: "Business", answers: ["Business and Enterprise include it.", "It is included in the Business and Enterprise plans.", "Single sign-on comes with Business and Enterprise."] },
  { input: { question: "What is the upload limit on the free plan?" }, expected: "100 MB", answers: ["The limit is 100 MB.", "On the free plan you can upload files of up to 100 MB.", "Files can be up to 2 GB."] },
  { input: { question: "Does the standard warranty cover water damage?" }, expected: "No", answers: ["No, it covers manufacturing defects only.", "No. The extended plan does.", "No, water damage is not covered."] },
  { input: { question: "How long does a refund take?" }, expected: "5 to 7", answers: ["Refunds take 5 to 7 business days.", "Usually about a week.", "It takes 5 to 7 business days."] },
  { input: { question: "Can I change the address after ordering?" }, expected: "leaves the warehouse", answers: ["Yes, until the parcel leaves the warehouse.", "Yes, before it leaves the warehouse.", "Yes, at any time."] },
  { input: { question: "Is phone support available on weekends?" }, expected: "do not know", answers: ["I do not know. The passages do not mention it.", "I do not know.", "Yes, from 9 to 17."] },
  { input: { question: "How do I download an invoice?" }, expected: "Billing", answers: ["Open Settings, then Billing, and choose Download.", "Go to Billing in your settings.", "Open Billing and choose the invoice."] },
];

export const JSON_CASES = [
  { input: { message: "I was charged twice." }, recordedOutput: '{"topic":"billing","urgent":true}' },
  { input: { message: "Where is my parcel?" }, recordedOutput: '{"topic":"delivery","urgent":false}' },
  { input: { message: "The app crashes on start." }, recordedOutput: '{"topic":"technical","urgent":true}' },
  { input: { message: "Please delete my account." }, recordedOutput: "Topic: account" },
  { input: { message: "Do you have a student discount?" }, recordedOutput: '{"topic":"sales","urgent":"no"}' },
  { input: { message: "How do I cancel?" }, recordedOutput: undefined },
];
export const TOPIC_SCHEMA = {
  type: "object",
  required: ["topic", "urgent"],
  additionalProperties: false,
  properties: { topic: { type: "string", enum: ["billing", "delivery", "technical", "account", "sales"] }, urgent: { type: "boolean" } },
};
