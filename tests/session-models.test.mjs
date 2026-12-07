import test from "node:test";
import assert from "node:assert/strict";
import { registerSessionModelChooser } from "../lib/session-model-chooser.mjs";

const local = { provider: "local", id: "alpha", name: "Alpha" };
const cloud = { provider: "cloud", id: "beta", name: "Beta" };
function harness(answers = [], entries = [], hasUI = true) {
	const handlers = {}, commands = {}, selected = [], saved = [], notices = [];
	const ctx = {
		hasUI, model: local, isIdle: () => true,
		modelRegistry: { getAvailable: () => [local, cloud] },
		sessionManager: { getBranch: () => entries },
		ui: {
			select: async (title, options) => {
				const next = answers.shift();
				return typeof next === "function" ? next(title, options) : next;
			},
			input: async () => answers.shift(),
			notify: (...args) => notices.push(args), setStatus() {},
		},
	};
	const pi = {
		on: (name, fn) => { handlers[name] = fn; },
		registerCommand: (name, command) => { commands[name] = command; },
		setModel: async (model) => { selected.push(model); return true; },
		appendEntry: (type, data) => saved.push({ type, data }),
	};
	registerSessionModelChooser(pi);
	return { ctx, pi, handlers, commands, selected, saved, notices, answers };
}
const choose = (pattern) => (_title, options) => options.find((x) => x.includes(pattern));
const keep = (_title, options) => options[0];

test("headless startup never asks or changes model defaults", async () => {
	const h = harness([() => { throw Error("unexpected prompt"); }], [], false);
	await h.handlers.session_start({ reason: "startup" }, h.ctx);
	assert.deepEqual(h.selected, []);
	assert.deepEqual(h.saved, []);
});

test("choosing the main model and same-model subagents applies to actual tool inputs", async () => {
	const h = harness([choose("cloud/beta"), "Same as main agent"]);
	await h.handlers.session_start({ reason: "startup" }, h.ctx);
	assert.deepEqual(h.selected, [cloud]);
	const input = { workflow: "parallel", model: "old/model", args: { tasks: [
		{ agent: "scout", task: "a", model: "old/model" }, { agent: "worker", task: "b" },
	] } };
	h.handlers.tool_call({ toolName: "subagent", input });
	assert.equal(input.model, "cloud/beta");
	assert.deepEqual(input.args.tasks.map((x) => x.model), ["cloud/beta", "cloud/beta"]);
	assert.equal(h.saved[0].data.shared, "cloud/beta");
});

test("canceling the main or subagent chooser is atomic", async () => {
	for (const answers of [[undefined], [choose("cloud/beta"), undefined]]) {
		const h = harness(answers);
		await h.handlers.session_start({ reason: "startup" }, h.ctx);
		assert.deepEqual(h.selected, []);
		assert.deepEqual(h.saved, []);
	}
});

test("keeping configured role defaults does not override explicit or configured models", async () => {
	const h = harness([keep, "Configured role defaults"]);
	await h.handlers.session_start({ reason: "new" }, h.ctx);
	const input = { agent: "scout", model: "cloud/beta", task: "a" };
	h.handlers.tool_call({ toolName: "subagent", input });
	assert.equal(input.model, "cloud/beta");
	assert.deepEqual(h.selected, []);
});

test("a shared subagent choice leaves the main model unchanged", async () => {
	const h = harness([keep, "Choose one model for all", choose("cloud/beta")]);
	await h.handlers.session_start({ reason: "startup" }, h.ctx);
	assert.deepEqual(h.selected, []);
	const input = { agent: "scout", task: "a" };
	h.handlers.tool_call({ toolName: "subagent", input });
	assert.equal(input.model, "cloud/beta");
});

test("per-role choices cover single calls, parallel tasks and chain steps", async () => {
	const h = harness([keep, "Choose by role", "scout", choose("cloud/beta"), "worker", choose("local/alpha"), "Done"]);
	await h.handlers.session_start({ reason: "startup" }, h.ctx);
	for (const input of [
		{ args: { tasks: [{ agent: "scout", task: "a" }, { agent: "worker", task: "b" }, { agent: "reviewer", task: "c" }] }, workflow: "parallel" },
		{ args: { steps: [{ agent: "scout", task: "a" }, { agent: "worker", task: "b" }, { agent: "reviewer", task: "c" }] }, workflow: "chain" },
	]) {
		h.handlers.tool_call({ toolName: "subagent", input });
		const tasks = input.args.tasks ?? input.args.steps;
		assert.deepEqual(tasks.map((x) => x.model), ["cloud/beta", "local/alpha", undefined]);
	}
	const input = { agent: "scout", task: "a" };
	h.handlers.tool_call({ toolName: "subagent", input });
	assert.equal(input.model, "cloud/beta");
});

test("reload restores choices from the current branch without prompting", async () => {
	const h = harness([], [{ type: "custom", customType: "session-model-choices", data: { shared: "local/alpha", roles: {} } }]);
	await h.handlers.session_start({ reason: "reload" }, h.ctx);
	const input = { agent: "worker", task: "a" };
	h.handlers.tool_call({ toolName: "subagent", input });
	assert.equal(input.model, "local/alpha");
	assert.deepEqual(h.saved, []);
});

test("administrative subagent calls and unrelated tools are unchanged", async () => {
	const h = harness([keep, "Same as main agent"]);
	await h.handlers.session_start({ reason: "startup" }, h.ctx);
	for (const event of [{ toolName: "subagent", input: { action: "status" } }, { toolName: "bash", input: { command: "true" } }]) {
		const before = structuredClone(event);
		h.handlers.tool_call(event);
		assert.deepEqual(event, before);
	}
});

test("missing authentication does not commit a partial selection", async () => {
	const h = harness([choose("cloud/beta"), "Same as main agent"]);
	h.pi.setModel = async () => false;
	await h.handlers.session_start({ reason: "startup" }, h.ctx);
	assert.deepEqual(h.saved, []);
	assert.equal(h.notices[0][1], "error");
});

test("session-models command offers the chooser again", async () => {
	const h = harness([keep, "Same as main agent"]);
	await h.commands["session-models"].handler("", h.ctx);
	assert.equal(h.saved.length, 1);
});

test("role names never read inherited object properties as model choices", async () => {
	const h = harness([keep, "Configured role defaults"]);
	await h.handlers.session_start({ reason: "startup" }, h.ctx);
	const input = { agent: "toString", task: "a" };
	h.handlers.tool_call({ toolName: "subagent", input });
	assert.equal(input.model, undefined);
});

test("shared defaults do not rewrite executable workflow text", async () => {
	const h = harness([keep, "Same as main agent"]);
	await h.handlers.session_start({ reason: "startup" }, h.ctx);
	const input = { workflow: true, args: { script: 'await runs.run("a", {agent:"scout", model:"cloud/beta", task:"x"})' } };
	const script = input.args.script;
	h.handlers.tool_call({ toolName: "subagent", input });
	assert.equal(input.model, "local/alpha");
	assert.equal(input.args.script, script);
});

test("RPC startup returns so Pi can begin reading dialog responses", async () => {
	const h = harness();
	h.ctx.mode = "rpc";
	let cancel;
	h.ctx.ui.select = () => new Promise((resolve) => { cancel = resolve; });
	let returned = false;
	const start = h.handlers.session_start({ reason: "startup" }, h.ctx).then(() => { returned = true; });
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(returned, true);
	cancel(undefined);
	await start;
});
