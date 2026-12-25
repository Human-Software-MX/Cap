import { describe, expect, it } from "vitest";
import {
	createEditTranscript,
	getFillerWordIds,
	planFillerCuts,
} from "@/lib/edit-transcript";
import {
	resolveWhisperConfig,
	whisperLanguageCode,
	whisperResponseToEditResult,
} from "@/lib/whisper";

type Env = Parameters<typeof resolveWhisperConfig>[0];

function env(values: Record<string, string | undefined>) {
	return values as unknown as Env;
}

describe("whisper provider", () => {
	it("translates the language Whisper reports into a code", () => {
		expect(whisperLanguageCode("spanish")).toBe("es");
		expect(whisperLanguageCode("Spanish")).toBe("es");
		expect(whisperLanguageCode("english")).toBe("en");
		expect(whisperLanguageCode("es")).toBe("es");
		expect(whisperLanguageCode("pt-br")).toBe("pt-br");
		expect(whisperLanguageCode("klingon")).toBeNull();
		expect(whisperLanguageCode("")).toBeNull();
		expect(whisperLanguageCode(undefined)).toBeNull();
	});

	it("prefers an explicit endpoint, then Groq, then OpenAI", () => {
		expect(
			resolveWhisperConfig(
				env({
					WHISPER_API_URL: "http://local/v1/",
					WHISPER_API_KEY: "k",
					WHISPER_MODEL: "custom",
				}),
			),
		).toEqual({ baseUrl: "http://local/v1", apiKey: "k", model: "custom" });

		expect(
			resolveWhisperConfig(env({ GROQ_API_KEY: "g", OPENAI_API_KEY: "o" })),
		).toMatchObject({ apiKey: "g", model: "whisper-large-v3-turbo" });

		expect(resolveWhisperConfig(env({ OPENAI_API_KEY: "o" }))).toMatchObject({
			apiKey: "o",
			model: "whisper-1",
		});

		expect(resolveWhisperConfig(env({}))).toBeNull();
	});

	it("ignora las variables declaradas y vacías", () => {
		// Así llegan en una instalación existente: definidas, sin valor. Si una
		// cadena vacía cuenta como credencial, la petición sale sin autorización.
		expect(
			resolveWhisperConfig(
				env({
					WHISPER_API_KEY: "",
					WHISPER_API_URL: "",
					WHISPER_MODEL: "",
					GROQ_API_KEY: "",
					OPENAI_API_KEY: "sk-real",
				}),
			),
		).toEqual({
			baseUrl: "https://api.openai.com/v1",
			apiKey: "sk-real",
			model: "whisper-1",
		});

		expect(
			resolveWhisperConfig(env({ WHISPER_API_KEY: "", OPENAI_API_KEY: "" })),
		).toBeNull();
	});

	it("turns Whisper seconds into the milliseconds the editor cuts on", () => {
		const result = whisperResponseToEditResult(
			{
				language: "spanish",
				words: [
					{ word: " Entonces", start: 0.12, end: 0.6 },
					{ word: "este", start: 1.2, end: 1.48 },
					{ word: "sin-tiempos" },
					{ word: "vacío", start: 2, end: 2 },
					{ word: "seguimos", start: 2.1, end: 2.64 },
				],
			},
			"whisper-1",
		);

		expect(result.language_code).toBe("es");
		expect(result.words).toEqual([
			{ text: "Entonces", start: 120, end: 600 },
			{ text: "este", start: 1_200, end: 1_480 },
			{ text: "seguimos", start: 2_100, end: 2_640 },
		]);
	});

	it("feeds the Spanish filler cleanup end to end", () => {
		const transcript = createEditTranscript(
			whisperResponseToEditResult(
				{
					language: "spanish",
					words: [
						{ word: "Bueno", start: 0, end: 0.38 },
						{ word: "entonces", start: 0.4, end: 0.9 },
						{ word: "este", start: 1.4, end: 1.7 },
						{ word: "eh", start: 2, end: 2.16 },
						{ word: "seguimos", start: 2.2, end: 2.8 },
					],
				},
				"whisper-1",
			),
			4_000,
		);

		const ids = getFillerWordIds(transcript.words, transcript.languageCode);
		const quitadas = transcript.words
			.filter((word) => ids.has(word.id))
			.map((word) => word.text);

		expect(quitadas).toEqual(["este", "eh"]);
		expect(
			planFillerCuts(transcript.words, 4_000, transcript.languageCode)
				.fillerCount,
		).toBe(2);
	});
});
