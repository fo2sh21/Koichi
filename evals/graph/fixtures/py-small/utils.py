def traced(fn):
    return fn


@traced
def format_id(value):
    return f"#{value}"


async def fetch_name(value):
    return f"user-{value}"
