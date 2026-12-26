import { serverEnv } from "@cap/env";
import {
	AI_GENERATION_LANGUAGE_AUTO,
	type AiGenerationLanguage,
} from "@cap/web-domain";
import type { AssemblyAIEditResult } from "@/lib/edit-transcript";

/**
 * Whisper through any OpenAI-compatible endpoint, as a second transcription
 * provider next to AssemblyAI.
 *
 * The editor cuts on words, so this asks for word-level timestamps and returns
 * them in the shape `createEditTranscript` already understands. Whisper reports
 * seconds; the edit transcript is milliseconds.
 */

const DEFAULT_GROQ_MODEL = "whisper-large-v3-turbo";
const DEFAULT_OPENAI_MODEL = "whisper-1";
const GROQ_BASE_URL = "https://api.groq.com/openai/v1";
const OPENAI_BASE_URL = "https://api.openai.com/v1";

/** Both providers reject audio over 25 MB. */
export const WHISPER_MAX_AUDIO_BYTES = 25 * 1024 * 1024;

/**
 * Whisper writes a tidy transcript by default and drops hesitations. The
 * prompt is the documented way to bias it: it continues the style of whatever
 * it is given, so a verbatim sample keeps "este", "eh" and "o sea" in the
 * words the editor is meant to cut.
 *
 * The sample is written in the language being transcribed. A prompt in the
 * wrong language nudges Whisper towards that language, so with no language
 * fixed it gets a short bilingual one.
 */
const VERBATIM_PROMPTS: Record<string, string> = {
	es: "Transcripción literal, palabra por palabra, con muletillas y titubeos: bueno, este... eh, o sea, mmm, pues, digo, ¿no?",
	en: "Verbatim transcript, word for word, keeping filler words: well, um, uh, er, hmm, you know, like, I mean.",
};

const VERBATIM_PROMPT_FALLBACK = `${VERBATIM_PROMPTS.en} ${VERBATIM_PROMPTS.es}`;

export function verbatimPrompt(language: AiGenerationLanguage) {
	if (language === AI_GENERATION_LANGUAGE_AUTO) return VERBATIM_PROMPT_FALLBACK;
	return VERBATIM_PROMPTS[language] ?? VERBATIM_PROMPT_FALLBACK;
}

export type WhisperConfig = {
	baseUrl: string;
	apiKey: string;
	model: string;
};

/**
 * Una variable declarada y sin valor llega como cadena vacía, no como
 * ausente. Tratarla como un valor dejaba la petición sin credencial y la
 * transcripción respondía 401.
 */
function conValor(value: string | undefined | null) {
	const texto = value?.trim();
	return texto ? texto : undefined;
}

export function resolveWhisperConfig(
	env: ReturnType<typeof serverEnv>,
): WhisperConfig | null {
	const explicitKey = conValor(env.WHISPER_API_KEY);
	const groqKey = conValor(env.GROQ_API_KEY);
	const openaiKey = conValor(env.OPENAI_API_KEY);
	const baseUrl = conValor(env.WHISPER_API_URL);
	const model = conValor(env.WHISPER_MODEL);

	if (baseUrl) {
		const apiKey = explicitKey ?? groqKey ?? openaiKey;
		if (!apiKey) return null;
		return {
			baseUrl: baseUrl.replace(/\/$/, ""),
			apiKey,
			model: model ?? DEFAULT_GROQ_MODEL,
		};
	}

	// Groq first: it serves Whisper through the same API, cheaper and faster.
	if (groqKey) {
		return {
			baseUrl: GROQ_BASE_URL,
			apiKey: explicitKey ?? groqKey,
			model: model ?? DEFAULT_GROQ_MODEL,
		};
	}

	if (openaiKey) {
		return {
			baseUrl: OPENAI_BASE_URL,
			apiKey: explicitKey ?? openaiKey,
			model: model ?? DEFAULT_OPENAI_MODEL,
		};
	}

	return null;
}

export function isWhisperConfigured() {
	return resolveWhisperConfig(serverEnv()) !== null;
}

/**
 * Whisper reports the language it detected by its English name. The edit
 * transcript stores a code, and the filler cleanup reads it to decide whether
 * Spanish discourse fillers apply, so the name is translated back here.
 */
const LANGUAGE_CODES: Record<string, string> = {
	english: "en",
	spanish: "es",
	french: "fr",
	german: "de",
	portuguese: "pt",
	italian: "it",
	dutch: "nl",
	polish: "pl",
	romanian: "ro",
	slovak: "sk",
	russian: "ru",
	turkish: "tr",
	japanese: "ja",
	korean: "ko",
	chinese: "zh",
	arabic: "ar",
	hindi: "hi",
	bengali: "bn",
	tamil: "ta",
	telugu: "te",
	marathi: "mr",
	gujarati: "gu",
	urdu: "ur",
	persian: "fa",
	hebrew: "he",
};

export function whisperLanguageCode(reported: unknown): string | null {
	if (typeof reported !== "string") return null;
	const value = reported.trim().toLowerCase();
	if (!value) return null;
	if (/^[a-z]{2}(-[a-z0-9]+)?$/.test(value)) return value;
	return LANGUAGE_CODES[value] ?? null;
}

/**
 * Whisper entrega las palabras sin puntuar, y la puntuación es justo lo que
 * distingue una muletilla de la misma palabra en su uso normal: "Y, este, en
 * caso de" frente a "este listado". El texto completo sí viene puntuado, así
 * que se recorre en paralelo para devolverle a cada palabra el signo que la
 * sigue.
 */
export function adjuntarPuntuacion(
	palabras: readonly { word: string; start: number; end: number }[],
	texto: string,
) {
	let cursor = 0;
	return palabras.map((palabra) => {
		const limpia = palabra.word.trim();
		if (!limpia) return palabra;
		const desde = texto.indexOf(limpia, cursor);
		if (desde === -1) return { ...palabra, word: limpia };
		cursor = desde + limpia.length;
		const signo = /^[,.;:!?…]+/.exec(texto.slice(cursor, cursor + 3));
		return { ...palabra, word: signo ? limpia + signo[0] : limpia };
	});
}

type WhisperWord = { word?: unknown; start?: unknown; end?: unknown };

type WhisperResponse = {
	text?: unknown;
	language?: unknown;
	duration?: unknown;
	words?: readonly WhisperWord[] | null;
};

function seconds(value: unknown) {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * Whisper's words in the shape `createEditTranscript` reads. Words without
 * usable timings are dropped: a cut needs both ends.
 */
export function whisperResponseToEditResult(
	response: WhisperResponse,
	model: string,
): AssemblyAIEditResult {
	const crudas = Array.isArray(response.words) ? response.words : [];
	const utiles = crudas.flatMap((word) => {
		const text = typeof word.word === "string" ? word.word.trim() : "";
		const start = seconds(word.start);
		const end = seconds(word.end);
		if (!text || start === null || end === null || end <= start) return [];
		return [{ word: text, start, end }];
	});
	const texto = typeof response.text === "string" ? response.text : "";
	const words = texto ? adjuntarPuntuacion(utiles, texto) : utiles;

	return {
		speech_model_used: model,
		language_code: whisperLanguageCode(response.language),
		words: words.map((word) => ({
			text: word.word,
			start: Math.round(word.start * 1000),
			end: Math.round(word.end * 1000),
		})),
	};
}

export class WhisperAudioTooLargeError extends Error {
	constructor(bytes: number) {
		super(
			`Audio is ${Math.round(bytes / (1024 * 1024))} MB; Whisper accepts up to 25 MB`,
		);
		this.name = "WhisperAudioTooLargeError";
	}
}

export async function transcribeWithWhisper(
	audio: Buffer,
	language: AiGenerationLanguage,
	config: WhisperConfig,
): Promise<AssemblyAIEditResult> {
	if (audio.byteLength > WHISPER_MAX_AUDIO_BYTES) {
		throw new WhisperAudioTooLargeError(audio.byteLength);
	}

	const form = new FormData();
	form.append("file", new Blob([new Uint8Array(audio)]), "audio.mp4");
	form.append("model", config.model);
	form.append("response_format", "verbose_json");
	form.append("timestamp_granularities[]", "word");
	form.append("prompt", verbatimPrompt(language));
	// Temperature 0 keeps Whisper from paraphrasing what it heard.
	form.append("temperature", "0");
	if (language !== AI_GENERATION_LANGUAGE_AUTO) {
		form.append("language", language);
	}

	const response = await fetch(`${config.baseUrl}/audio/transcriptions`, {
		method: "POST",
		headers: { Authorization: `Bearer ${config.apiKey}` },
		body: form,
	});

	if (!response.ok) {
		const detail = await response.text().catch(() => "");
		throw new Error(
			`Whisper transcription failed (${response.status} ${response.statusText}): ${detail.slice(0, 500)}`,
		);
	}

	const payload = (await response.json()) as WhisperResponse;
	const result = whisperResponseToEditResult(payload, config.model);

	if (result.words?.length === 0) {
		throw new Error("Whisper returned no words with timings");
	}

	return result;
}
