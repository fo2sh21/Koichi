class Store:
    def __init__(self):
        self.rows = []

    def add(self, row):
        if not row:
            return False
        if "id" not in row:
            row["id"] = len(self.rows) + 1
        self.rows.append(row)
        return True

    def get(self, id):
        for r in self.rows:
            if r["id"] == id:
                return r
        return None
