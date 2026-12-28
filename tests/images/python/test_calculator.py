import unittest

import calculator


class CalculatorTest(unittest.TestCase):
    def test_add(self):
        self.assertEqual(calculator.add(2, 3), 5)

    def test_divide(self):
        with self.assertRaises(ZeroDivisionError):
            calculator.divide(1, 0)

    @unittest.skip("to see that this works")
    def test_skipped(self):
        self.fail()

    def test_wrong(self):
        self.assertEqual(calculator.add(2, 2), 5)
