import { describe, expect, test } from "bun:test";
import {
	parseMissionConfig,
	parseReviewerVerdict,
} from "../src/engine/checks.ts";

describe("mission checks configuration", () => {
	test("accepts strict named checks and documented defaults", () => {
		expect(parseMissionConfig('[checks]\ntest = "bun test"')).toEqual({
			target: "main",
			checks: [{ name: "test", command: "bun test" }],
			budgets: { wallTimeMs: 7_200_000, reviewRounds: 2 },
			prompt: "",
			mcp: [],
			models: {},
		});
	});

	test("fails closed for unknown keys, empty checks, and non-main targets", () => {
		for (const source of [
			'[checks]\ntest = "bun test"\n[budgets]\nwat = 1',
			"[checks]",
			'target = "develop"\n[checks]\ntest = "true"',
			'[checks]\ntest = "true"\n[budgets]\nreview_rounds = 0',
		])
			expect(() => parseMissionConfig(source)).toThrow();
	});

	test("rejects overflowing durations and trailing multiline data", () => {
		for (const source of [
			'[checks]\ntest = "true"\n[budgets]\nwall_time = "999999999999999999999h"',
			'prompt = """\nbrief\n""" unexpected\n[checks]\ntest = "true"',
			'prompt = """brief""" garbage """\n[checks]\ntest = "true"',
		])
			expect(() => parseMissionConfig(source)).toThrow();
	});

	test("rejects unknown prototype keys instead of hiding them", () => {
		expect(() =>
			parseMissionConfig('__proto__ = []\n[checks]\ntest = "true"'),
		).toThrow();
	});

	test("review verdict requires exact structured approve/revise object", () => {
		expect(
			parseReviewerVerdict('{"verdict":"revise","findings":["bug"]}'),
		).toEqual({
			verdict: "revise",
			findings: ["bug"],
		});
		expect(() => parseReviewerVerdict("Looks good, approved!")).toThrow();
		expect(() =>
			parseReviewerVerdict('{"verdict":"approve","findings":[],"extra":true}'),
		).toThrow();
	});
});
