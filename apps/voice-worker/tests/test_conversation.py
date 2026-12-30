import unittest
from datetime import date
from unittest.mock import AsyncMock, MagicMock, patch

from voice.api import Models
from voice.conversation import UNKNOWN, Conversation, parse_tool, slot


def configuration():
    return {
        "language": "tr-TR",
        "name": "Ece",
        "number": "101",
        "direction": "inbound",
        "greeting": "Merhaba",
        "instructions": "Servis randevusu ver.",
        "tools": [
            {
                "type": "function",
                "function": {"name": name, "description": name},
                "requires_confirmation": name in ("book_appointment", "submit"),
            }
            for name in ("check_availability", "book_appointment", "transfer", "submit")
        ],
        "operations": [],
        "transcript": [],
    }


def tool(name, args="{}"):
    return '<tool_call>{"name":"' + name + '","arguments":' + args + "}</tool_call>"


WHEN = "2027-01-02T15:00"
CHECK = tool("check_availability", '{"time":"' + WHEN + '"}')


class ConversationTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.config = configuration()
        self.api = AsyncMock()
        self.models = AsyncMock()
        self.call = Conversation(self.config, self.api, self.models)

    async def test_confirm_same_slot_only(self):
        self.models.chat.return_value = CHECK
        self.api.tool.return_value = {"status": "ok", "available": True, "time": WHEN}
        prompt = await self.call.answer("Cumartesi üç uygun mu?", {})
        self.assertIn("2 Ocak Cumartesi günü saat 15:00", prompt)
        self.api.tool.assert_awaited_once_with(
            "check_availability", {"time": WHEN}, False
        )
        self.call.heard(prompt)
        self.api.tool.return_value = {"status": "booked", "time": WHEN}
        reply = await self.call.answer("Evet, onaylıyorum.", {})
        self.assertIn("kaydettim", reply)
        self.api.tool.assert_awaited_with("book_appointment", {"time": WHEN}, True)
        self.assertEqual(self.models.chat.await_count, 1)

    async def test_weekday_survives_the_new_year_boundary(self):
        self.models.chat.return_value = tool(
            "check_availability", '{"time":"2027-01-05T14:00"}'
        )
        when = "2026-12-31T14:00"
        self.api.tool.return_value = {"status": "ok", "available": True, "time": when}
        with patch("voice.conversation.today", return_value=date(2026, 12, 30)):
            prompt = await self.call.answer(
                "Perşembe saat 14 için randevu almak istiyorum.", {}
            )
        self.api.tool.assert_awaited_once_with(
            "check_availability", {"time": when}, False
        )
        self.assertIn("31 Aralık Perşembe günü saat 14:00", prompt)
        self.call.heard(prompt)
        self.assertEqual(self.call.pending, ("book_appointment", {"time": when}))

    async def test_conflicting_dates_require_clarification(self):
        self.models.chat.return_value = CHECK
        for question in (
            "Salı veya Cumartesi saat üçe randevu alabilir miyim?",
            "31 Aralık Perşembe saat 15:00 için randevu istiyorum.",
        ):
            self.assertIn("Hangi gün", await self.call.answer(question, {}))
        self.api.tool.assert_not_awaited()

    async def test_model_cannot_confirm_for_caller(self):
        self.models.chat.return_value = tool(
            "book_appointment", '{"time":"' + WHEN + '"}'
        )
        self.call.pending = "book_appointment", {"time": WHEN}
        await self.call.answer("Evet ama saat dört olsun.", {})
        self.api.tool.assert_not_awaited()

    async def test_transfer_and_permissions(self):
        self.models.chat.return_value = tool("transfer")
        self.api.tool.return_value = {"status": "busy"}
        self.assertIn("meşgul", await self.call.answer("Yetkiliye bağlar mısınız?", {}))
        self.api.tool.assert_awaited_once_with("transfer", {}, False)
        self.models.chat.return_value = tool("unknown")
        self.assertEqual(UNKNOWN, await self.call.answer("Bir işlem yap.", {}))
        self.assertEqual(self.api.tool.await_count, 1)

    async def test_custom_post_requires_confirmation(self):
        self.models.chat.return_value = tool("submit", '{"id":"12345"}')
        prompt = await self.call.answer("İşlemi başlat.", {})
        self.assertIn("12345", prompt)
        self.api.tool.assert_not_awaited()
        self.call.heard(prompt)
        self.api.tool.return_value = {"status": "ok", "value": "Kargoya verildi."}
        self.assertEqual("Kargoya verildi.", await self.call.answer("Evet.", {}))
        self.api.tool.assert_awaited_once_with("submit", {"id": "12345"}, True)

    async def test_interrupted_offer_cannot_be_confirmed(self):
        self.models.chat.return_value = CHECK
        self.api.tool.return_value = {"status": "ok", "available": True, "time": WHEN}
        await self.call.answer("Üç için müsait misiniz?", {})
        self.models.chat.return_value = "Hangi saat uygundu?"
        await self.call.answer("Evet", {})
        self.assertEqual(self.api.tool.await_count, 1)

    async def test_appointment_retry_only_checks_the_requested_time(self):
        self.call.heard("Cumartesi akşam beşe kadar açığız.")
        when = "2027-01-02T11:00"
        self.models.chat.side_effect = [
            "Randevunuzu kaydettik.",
            tool("check_availability", '{"time":"' + when + '"}'),
        ]
        self.api.tool.return_value = {"status": "ok", "time": when, "available": True}
        metrics = {}
        prompt = await self.call.answer(
            "O zaman saat 11'e randevu alabilir miyim?", metrics
        )
        messages, tools, timings = self.models.chat.await_args.args
        self.assertEqual(tools, [self.call.tools["check_availability"]])
        self.assertIs(timings, metrics)
        self.assertEqual(messages[1:], self.call.history)
        self.assertIn("11:00", prompt)
        self.assertIn("onaylıyor", prompt)
        self.assertIsNone(self.call.pending)
        self.api.tool.assert_awaited_once_with(
            "check_availability", {"time": when}, False
        )

    async def test_failed_repair_cannot_speak_or_execute_an_unverified_action(self):
        for request, retry in [
            ("Saat on bire randevu istiyorum.", "Elbette yer var."),
            ("İkiye randevu alabilir miyim?", tool("transfer")),
            ("On altı için servis randevusu lütfen.", tool("book_appointment")),
            (
                "Randevu için 13:30 olur mu?",
                tool("check_availability", '{"time":"2027-02-30T13:30"}'),
            ),
        ]:
            with self.subTest(request=request):
                self.models.chat.reset_mock()
                self.models.chat.side_effect = ["Kaydettim.", retry]
                reply = await self.call.answer(request, {})
                self.assertIn("Hangi gün", reply)
                self.assertEqual(self.models.chat.await_count, 2)
                self.api.tool.assert_not_awaited()
                self.assertIsNone(self.call.proposal)

    async def test_appointment_repair_leaves_faqs_and_non_calendar_agents_alone(self):
        for question in (
            "Randevu için saat kaça kadar açıksınız?",
            "Bir randevu kaç saat sürer?",
            "Saat üçte açık mısınız?",
        ):
            self.models.chat.return_value = "Saat beşe kadar açığız."
            self.assertEqual(
                await self.call.answer(question, {}), self.models.chat.return_value
            )
        self.call.tools.pop("check_availability")
        self.models.chat.return_value = "Randevu hizmetimiz bulunmuyor."
        self.assertEqual(
            await self.call.answer("Saat 11 için randevu?", {}),
            self.models.chat.return_value,
        )
        self.assertEqual(self.models.chat.await_count, 4)

    async def test_repair_uses_latest_time_and_respects_blocked_calendar(self):
        request = "Saat dörde randevu mümkün mü?"
        self.models.chat.side_effect = ["Olur.", "Evet.", "Müsait.", CHECK]
        self.call.heard(await self.call.answer(request, {}))
        self.api.tool.return_value = {"status": "ok", "time": WHEN, "available": False}
        await self.call.answer("Cumartesi saat üçe.", {})
        self.api.tool.assert_awaited_once_with(
            "check_availability", {"time": WHEN}, False
        )
        self.call.blocked.add("check_availability")
        self.models.chat.side_effect = ["Yer var."]
        self.assertEqual(await self.call.answer(request, {}), UNKNOWN)
        self.assertEqual(self.api.tool.await_count, 1)

    async def test_retry_timings_include_both_requests(self):
        http = MagicMock()
        response = http.post.return_value.__aenter__.return_value
        response.status = 200
        response.read.return_value = b'{"text":"ok"}'
        response.headers = {
            "X-Queue-Ms": "1",
            "X-Inference-Ms": "8",
            "X-First-Token-Ms": "4",
        }
        models = Models(http)
        metrics = {}
        with (
            patch("voice.api.bearer", return_value={}),
            patch("voice.api.monotonic", side_effect=[0, 0.01, 0.02, 0.04]),
        ):
            await models.chat([], [], metrics)
            await models.chat([], [], metrics)
        self.assertEqual(metrics["llm_ms"], 30)
        self.assertEqual(metrics["llm_queue_ms"], 2)
        self.assertEqual(metrics["llm_inference_ms"], 16)
        self.assertEqual(metrics["llm_first_token_ms"], 4)
        self.assertEqual(metrics["llm_retry_first_token_ms"], 4)

    async def test_recovery_uses_persisted_result(self):
        self.config["operations"] = [
            {"name": "book_appointment", "result": {"status": "booked", "time": WHEN}}
        ]
        self.config["transcript"] = [
            {"role": "user", "text": "Evet", "confirmed": True},
            {"role": "assistant", "text": "Randevu", "confirmed": False},
        ]
        recovered = Conversation(self.config, self.api, self.models)
        self.assertEqual(recovered.history, [{"role": "user", "content": "Evet"}])
        self.assertIn(slot(WHEN), recovered.opening(True))
        self.api.tool.assert_not_called()
        self.config["operations"][0]["result"] = {"status": "unknown"}
        self.assertIn(UNKNOWN, recovered.opening(True))

    def test_reject_multiple_tool_calls(self):
        self.assertIsNone(parse_tool(CHECK + CHECK))

    def test_outbound_appointment(self):
        self.config.update(direction="outbound", appointment=WHEN)
        self.assertIn(slot(WHEN), self.call.opening(False))
