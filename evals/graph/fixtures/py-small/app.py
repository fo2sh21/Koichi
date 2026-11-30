import asyncio

from consts import MAX_RETRIES
from service import Service
from utils import fetch_name


async def main():
    svc = Service()
    svc.run("a")
    name = await fetch_name("b")
    return (svc, name, MAX_RETRIES)


asyncio.run(main())
