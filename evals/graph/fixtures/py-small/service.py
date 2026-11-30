from utils import format_id


class Service:
    retries = 0

    def __init__(self):
        self.log = []

    def run(self, value):
        out = format_id(value)
        self.log.append(out)
        return out
