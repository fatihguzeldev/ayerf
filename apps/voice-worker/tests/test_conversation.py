import unittest
from unittest.mock import AsyncMock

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
