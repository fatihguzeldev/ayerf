import logging

from aiohttp import web

from .worker import app

logging.basicConfig(level=logging.INFO)
web.run_app(app(), host="0.0.0.0", port=7861, access_log=None)
