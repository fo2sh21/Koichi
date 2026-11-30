class Outer:
    kind = "outer"

    class Inner:
        def __init__(self):
            self.tag = "inner"

        def label(self):
            return self.tag

    def __init__(self):
        self._name = "outer"

    @property
    def name(self):
        return self._name

    @name.setter
    def name(self, value):
        self._name = value
