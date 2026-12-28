// Exceptions unwind the stack, which needs tables from the program file.
#include <algorithm>
#include <iostream>
#include <map>
#include <memory>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>

struct Noisy {
    std::string name;
    ~Noisy() { std::cout << "destroys " << name << "\n"; }
};

int deeper(int n) {
    Noisy noisy{"level " + std::to_string(n)};
    if (n == 0) throw std::runtime_error("from the bottom");
    return deeper(n - 1);
}

int main() {
    try {
        deeper(2);
    } catch (const std::exception &error) {
        std::cout << "caught " << error.what() << "\n";
    }
    try {
        std::vector<int>(3).at(5);
    } catch (const std::out_of_range &) {
        std::cout << "out of range\n";
    }
    std::exception_ptr kept;
    std::thread([&] {
        try {
            throw 42;
        } catch (...) {
            kept = std::current_exception();
        }
    }).join();
    try {
        std::rethrow_exception(kept);
    } catch (int number) {
        std::cout << "from a thread: " << number << "\n";
    }
    std::map<std::string, int> counts;
    for (auto word : {"b", "a", "b"}) counts[word]++;
    for (auto &[word, count] : counts) std::cout << word << count << " ";
    std::vector<double> numbers{3, 1, 2};
    std::sort(numbers.begin(), numbers.end(), [](double a, double b) { return a > b; });
    std::cout << numbers[0] << " " << std::make_unique<int>(7).operator*() << std::endl;
}
