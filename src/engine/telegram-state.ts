import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineDoc, type Harness } from "@earendil-works/pi-durable";

const TelegramState = defineDoc<{
	offset: number;
	sends: string[];
	freeTextQuestion?: string;
}>({
	kind: "missiond.telegram-state",
	version: 1,
	scope: "session",
	initial: () => ({ offset: 0, sends: [] }),
	checkpointWhen: () => true,
});

/** Durable bridge cursor and at-most-once outbound reservations. */
export function telegramState(harness: Harness) {
	return {
		offset: async () =>
			(await harness.snapshot(TelegramState, BACKGROUND_CONTEXT))?.offset ?? 0,
		setOffset: async (offset: number) =>
			harness.commit(async (tx) => {
				(await tx.doc(TelegramState)).offset = offset;
			}, BACKGROUND_CONTEXT),
		reserveSend: async (key: string) =>
			harness.commit(async (tx) => {
				const state = await tx.doc(TelegramState);
				if (state.sends.includes(key)) return false;
				state.sends.push(key);
				return true;
			}, BACKGROUND_CONTEXT),
		freeTextQuestion: async () =>
			(await harness.snapshot(TelegramState, BACKGROUND_CONTEXT))
				?.freeTextQuestion,
		bindFreeTextQuestion: async (id?: string) =>
			harness.commit(async (tx) => {
				const state = await tx.doc(TelegramState);
				state.freeTextQuestion = id;
			}, BACKGROUND_CONTEXT),
	};
}
