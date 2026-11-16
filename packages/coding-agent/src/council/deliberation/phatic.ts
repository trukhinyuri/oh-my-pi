/**
 * Phatic gate (spec §5 routing, §12 chat latency): a message made only of greetings, thanks,
 * farewells, wishes, how-are-you, "I'm back", an invitation to talk or a request for a joke — plus
 * the persona's name and punctuation — asserts nothing and asks nothing about the world, so the turn
 * needs no extraction and no V and its conversational reply is shown without waiting for the router.
 *
 * The gate errs toward extraction: the message must be covered end to end by the closed phrase list
 * below; any other word, any digit, any assertion wording (`looksLikeAssertion`) or a long message
 * sends the turn down the normal path (extract → V when an issue is found). It can only skip the
 * router for text that carries no proposition, so it never routes a claim to chit-chat (§5).
 */
import { looksLikeAssertion } from "./extract";

/** Phrases over normalized text (lowercase, ё→е, words joined by single spaces, no punctuation). */
const PHRASES: readonly string[] = [
	// Greetings.
	"(?:ну )?привет(?:ик|ствую)?",
	"здравствуй(?:те)?",
	"салют",
	"хай",
	"доброе утро",
	"добрый (?:день|вечер)",
	"доброй ночи",
	"спокойной ночи",
	"hi(?: there)?",
	"hello(?: there)?",
	"hey(?: there)?",
	"howdy",
	"good (?:morning|afternoon|evening|night)",
	// How are you; what are you doing (the persona's own life is hers to talk about).
	"(?:ну )?как (?:ты|вы)(?: сама| сам)?",
	"(?:ну )?как (?:твои |у тебя |у вас )?дела",
	"как (?:поживаешь|настроение|жизнь|ты там)",
	"как (?:прошли|прошел твой|прошел) (?:выходные|день)",
	"(?:ну )?что нового",
	"чем (?:занята|занят|занимаешься)",
	"что делаешь",
	"how are you(?: doing)?(?: today)?",
	"how have you been",
	"how is it going",
	"how's it going",
	"how was your (?:weekend|day)",
	"what's up",
	"whats up",
	"what's new",
	"what are you up to",
	// Thanks.
	"спасибо(?: тебе)?(?: большое| огромное)?(?: за помощь)?(?: вчера| сегодня)?",
	"благодарю",
	"thanks?(?: you)?(?: so much| a lot| very much)?(?: for (?:the|your) help)?(?: yesterday| today)?",
	"cheers",
	// Farewells and wishes.
	"пока(?: пока)?",
	"до (?:завтра|встречи|связи|скорого|свидания)",
	"увидимся(?: завтра)?",
	"созвонимся",
	"спишемся",
	"(?:хорошего|отличного|удачного|приятного) (?:дня|вечера|выходных)",
	"удачи",
	"bye(?: bye)?",
	"goodbye",
	"see you(?: tomorrow| later| soon)?",
	"take care",
	"have a (?:nice|good|great) (?:day|evening|weekend|night)",
	// Presence.
	"я (?:вернулся|вернулась|снова здесь|снова тут|тут|здесь)",
	"i'm back",
	"i am back",
	"im back",
	// An invitation to talk or a joke.
	"(?:ну )?(?:что )?(?:давай )?(?:поболтаем|поговорим)(?: немного)?",
	"расскажи (?:анекдот|шутку)",
	"let's (?:chat|talk)(?: a bit)?",
	"lets (?:chat|talk)(?: a bit)?",
	"tell me a joke",
];

const LEADING = new RegExp(`^(?:${PHRASES.join("|")})(?: |$)`, "u");

/** Longer messages carry content beyond pleasantries; they take the normal path. */
const MAX_CHARS = 80;

function normalize(text: string): string {
	return text
		.toLowerCase()
		.replace(/ё/g, "е")
		.replace(/[’`]/g, "'")
		.replace(/[^\p{L}\p{N}' ]+/gu, " ")
		.replace(/\s+/g, " ")
		.trim();
}

/** True when `text` is only pleasantries addressed to the persona (named by `names`). */
export function isPhatic(text: string, names: readonly string[] = []): boolean {
	const raw = text.trim();
	if (!raw || raw.length > MAX_CHARS || /\p{N}/u.test(raw) || looksLikeAssertion(raw)) return false;
	const vocatives = new Set(names.map(normalize).filter(Boolean));
	let rest = normalize(raw)
		.split(" ")
		.filter(word => !vocatives.has(word))
		.join(" ");
	if (!rest) return false;
	while (rest) {
		const match = LEADING.exec(rest);
		if (!match) return false;
		rest = rest.slice(match[0].length);
	}
	return true;
}
