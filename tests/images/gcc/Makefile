parts = one two three four

program: main.o $(parts:=.o)
	$(CC) -o $@ $^

%.o: %.c
	$(CC) $(CFLAGS) -c -o $@ $<

main.c:
	printf 'int printf(const char *, ...);\n$(foreach p,$(parts),int $(p)(void);)\nint main(void) { printf("%%d\\n", $(foreach p,$(parts),$(p)() +) 0); }\n' > $@

$(parts:=.c):
	printf 'int $(@:.c=)(void) { return __LINE__ + sizeof "$(@:.c=)"; }\n' > $@

clean:
	rm -f *.o main.c $(parts:=.c) program
.PHONY: clean
