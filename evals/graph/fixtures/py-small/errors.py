class NotFoundError(Exception):
    def __init__(self, key):
        super().__init__(key)
        self.key = key


class Store:
    def __init__(self):
        self.items = {}

    def put(self, key, value):
        self.items[key] = value

    def get(self, key):
        if key not in self.items:
            raise NotFoundError(key)
        return self.items[key]
