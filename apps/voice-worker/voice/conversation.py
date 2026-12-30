import json
import re
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

DAYS = ("Pazartesi", "Salı", "Çarşamba", "Perşembe", "Cuma", "Cumartesi", "Pazar")
MONTHS = (
    "Ocak",
    "Şubat",
    "Mart",
    "Nisan",
    "Mayıs",
    "Haziran",
    "Temmuz",
    "Ağustos",
    "Eylül",
    "Ekim",
    "Kasım",
    "Aralık",
)
UNKNOWN = "İşlemin sonucunu doğrulayamadım. Bir yetkiliye danışmanızı öneririm."
REPEAT = "Sizi tam anlayamadım, tekrar eder misiniz?"
ASK_TIME = "Önce uygunluğu kontrol edelim. Hangi gün ve saati tercih edersiniz?"
HOUR = r"(?:[01]?\d|2[0-3]|sıfır|bir|iki|üç|dör[dt]|beş|altı|yedi|sekiz|dokuz|on|yirmi)"
# Detect an explicit time cue without turning it into a calendar argument ourselves.
TIME_CUE = re.compile(
    rf"\b(?:saat|sabah|akşam|öğlen)\s+{HOUR}\b|"
    rf"\b{HOUR}(?:[.:][0-5]\d|['’]?[ydt]?[ae]|\s+(?:için|buçuk))\b",
    re.IGNORECASE,
)


def slot(value):
    dt = datetime.fromisoformat(value)
    return f"{dt.day} {MONTHS[dt.month - 1]} {DAYS[dt.weekday()]} günü saat {dt:%H:%M}"


def confirmation(text):
    phrase = " ".join(
        re.findall(r"\w+", text.replace("İ", "i").replace("I", "ı").lower())
    )
    return bool(
        re.fullmatch(
            r"(?:evet )?(?:evet|olur|onaylıyorum|tamam|lütfen|randevuyu onaylıyorum|kaydedin|istiyorum)(?: lütfen)?",
            phrase,
        )
    )


def today():
    return datetime.now(ZoneInfo("Europe/Istanbul")).date()


def upcoming_dates():
    now = today()
    days = [now + timedelta(days=offset) for offset in range(8)]
    return ", ".join(f"{DAYS[d.weekday()]} {d:%Y-%m-%d}" for d in days)


def system_prompt(config):
    names = {tool["function"]["name"] for tool in config["tools"]}
    prompt = (
        f"You are {config['name']}. Answer as the business in one short Turkish sentence "
        "using first person plural (biz, açığız, kapalıyız). Only reply to the question. No markdown.\n"
        f"{config['instructions']}"
    )
    if "transfer" in names:
        prompt += "\nCall transfer immediately if asked for a human (yetkili, müşteri temsilcisi)."
    if "check_availability" in names:
        prompt += (
            f"\nToday and upcoming dates: {upcoming_dates()}.\n"
            "For appointments, call check_availability as soon as the date and time are available, "
            "using 24h local time (3 = 15:00) and the day from prior conversation."
        )
    return prompt


def parse_tool(response):
    match = re.fullmatch(
        r"[^<>]*<tool_call>\s*(\{.*?\})\s*</tool_call>\s*", response, re.DOTALL
    )
    if not match:
        return None
    try:
        call = json.loads(match[1])
    except ValueError:
        return None
    if (
        isinstance(call, dict)
        and isinstance(call.get("name"), str)
        and isinstance(call.get("arguments"), dict)
    ):
        return call["name"], call["arguments"]
    return None


def valid_slot(args):
    if set(args) != {"time"} or not isinstance(args["time"], str):
        return False
    try:
        dt = datetime.fromisoformat(args["time"])
    except ValueError:
        return False
    return dt.tzinfo is None and dt.isoformat(timespec="minutes") == args["time"]


def requested_date(text, value):
    # For a bare weekday and time, calculate the date locally. A model
    # can return a well-formed timestamp for the wrong day of the week.
    days = [
        i for i, day in enumerate(DAYS) if re.search(rf"\b{day}\b", text, re.IGNORECASE)
    ]
    if not days:
        return value
    if len(days) != 1:
        return None
    weekday = days[0]
    if re.match(rf"^{DAYS[weekday]}(?: günü)?,? saat\b", text.strip(), re.IGNORECASE):
        now = today()
        start = now + timedelta(days=(weekday - now.weekday()) % 7)
        return start.isoformat() + value[10:]
    return value if datetime.fromisoformat(value).weekday() == weekday else None


class Conversation:
    def __init__(self, config, api, models):
        if config.get("language") != "tr-TR":
            raise ValueError("only tr-TR supported")
        self.config = config
        self.api = api
        self.models = models
        self.tools = {tool["function"]["name"]: tool for tool in config["tools"]}
        self.history = [
            {"role": turn["role"], "content": turn["text"]}
            for turn in config["transcript"]
            if turn["confirmed"]
        ]
        self.pending = None
        self.proposal = None
        self.executing = False
        self.blocked = set()

    def opening(self, recovery):
        if recovery:
            operations = self.config["operations"]
            for operation in operations:
                if operation["result"]["status"] in ("unknown", "pending"):
                    self.blocked.add(operation["name"])
            if operations:
                last = operations[-1]
                status = last["result"]["status"]
                if (
                    status in ("booked", "unknown", "pending")
                    or last["name"] == "check_availability"
                ):
                    return "Tekrar hattayım. " + self.result(
                        last["name"], last["result"]
                    )
            return "Tekrar hattayım. Son söylediğinizi tekrar eder misiniz?"
        if self.config["direction"] == "outbound" and self.config.get("appointment"):
            when = slot(self.config["appointment"])
            return f"Merhaba, ben {self.config['name']}. {when} için randevunuzu hatırlatmak istedim."
        return self.config["greeting"]

    def heard(self, line):
        self.history.append({"role": "assistant", "content": line})
        self.pending, self.proposal = self.proposal, None

    def result(self, name, result):
        status = result["status"]
        if status in ("pending", "unknown"):
            self.blocked.add(name)
            return UNKNOWN
        if name == "transfer":
            return {
                "transferred": "",
                "busy": "Temsilcimiz şu anda meşgul. Size ben yardımcı olabilir miyim?",
                "timeout": "Temsilcimiz cevap vermedi. Size ben yardımcı olabilir miyim?",
                "rejected": "Temsilcimiz şu an aramayı alamıyor. Nasıl yardımcı olabilirim?",
            }.get(status, "Şu anda aktarım yapamadım. Görüşmemize devam edebiliriz.")
        if status == "booked":
            return f"Randevunuzu {slot(result['time'])} için kaydettim."
        if status == "unavailable":
            return "Bu saat artık dolu. Başka bir saat seçebilir misiniz?"
        if status != "ok":
            return UNKNOWN
        if name == "check_availability":
            when = slot(result["time"])
            if not result["available"]:
                return f"{when} için yerimiz yok. Başka bir saat uygun olur mu?"
            if "book_appointment" not in self.tools:
                return f"{when} için yerimiz var."
            self.proposal = ("book_appointment", {"time": result["time"]})
            return f"{when} için yerimiz var. Randevuyu onaylıyor musunuz?"
        return str(result.get("value") or UNKNOWN)[:400]

    async def answer(self, text, metrics):
        await self.api.webhook(
            "transcript", role="user", text=text, confirmed=True, metrics=dict(metrics)
        )
        previous = self.history[-1] if self.history else None
        self.history.append({"role": "user", "content": text})
        pending, self.pending, self.proposal = self.pending, None, None
        confirmed = bool(pending and confirmation(text))
        if confirmed:
            name, args = pending
        else:
            # Booking is only reachable by confirming the exact slot we read back.
            offered = [
                tool
                for key, tool in self.tools.items()
                if key != "book_appointment" and key not in self.blocked
            ]
            messages = [
                {"role": "system", "content": system_prompt(self.config)},
                *self.history[-10:],
            ]
            response = await self.models.chat(messages, offered, metrics)
            call = parse_tool(response)
            appointment = (
                re.search(r"\brandevu(?:su)?\b", text, re.IGNORECASE)
                or (pending and pending[0] == "book_appointment")
                or previous == {"role": "assistant", "content": ASK_TIME}
            )
            missing_check = not call or (
                call[0] == "check_availability" and not valid_slot(call[1])
            )
            if (
                missing_check
                and "check_availability" in self.tools
                and appointment
                and TIME_CUE.search(text)
            ):
                if "check_availability" in self.blocked:
                    return UNKNOWN
                # Only a read-only calendar lookup can ground an offer. Discard
                # the unspoken answer and retry once with the same conversation.
                repair = (
                    f"Today and upcoming dates in Istanbul: {upcoming_dates()}. "
                    "Use the latest time requested by the caller and the day discussed in this conversation. "
                    "Return only a check_availability tool call with local time YYYY-MM-DDTHH:mm. "
                    "If the requested day or time is unclear, return UNKNOWN."
                )
                retry = await self.models.chat(
                    [{"role": "system", "content": repair}, *messages[1:]],
                    [self.tools["check_availability"]],
                    metrics,
                )
                call = parse_tool(retry)
                if not call or call[0] != "check_availability":
                    return ASK_TIME
            if not call:
                if not response or "<" in response or "{" in response:
                    return REPEAT
                return response[:600]
            name, args = call
        if name not in self.tools or name in self.blocked:
            return UNKNOWN
        if name == "check_availability":
            if not valid_slot(args):
                return ASK_TIME
            requested = requested_date(text, args["time"])
            if not requested:
                return ASK_TIME
            args = {"time": requested}
        if not confirmed and name == "book_appointment":
            return ASK_TIME
        if not confirmed and self.tools[name].get("requires_confirmation"):
            if not isinstance(args.get("id"), str):
                return REPEAT
            self.proposal = (name, args)
            description = self.tools[name]["function"]["description"]
            return (
                f"{description[:160]} {args['id'][:80]} için işlemi onaylıyor musunuz?"
            )
        self.executing = True
        try:
            result = await self.api.tool(name, args, confirmed)
            return self.result(name, result)
        finally:
            self.executing = False
