// Runs a script in the Lua interpreter: the benchmark, or the first argument.
// Lua reports errors with longjmp, which needs wasm exceptions. This build
// aborts instead, so that all variants can be compared. See lua_sjlj in build.sh.
#include <stdio.h>
#include <stdlib.h>
#include "lua.h"
#include "lauxlib.h"
#include "lualib.h"
#include "wosix.h"

static const char script[] = {
#embed "bench.lua"
};

// Interpreters offer fork to their scripts. The benchmark never calls it, but it
// means that fork can happen anywhere below the interpreter's main loop.
static int lua_fork(lua_State *L) {
  lua_pushinteger(L, fork());
  return 1;
}

static int lua_wait(lua_State *L) {
  int status = 0;
  lua_pushinteger(L, wait(&status));
  lua_pushinteger(L, status);
  return 2;
}

int main(int argc, char **argv) {
  lua_State *L = luaL_newstate();
  lua_register(L, "fork", lua_fork);
  lua_register(L, "wait", lua_wait);
  static const luaL_Reg libs[] = {{LUA_GNAME, luaopen_base},
                                  {LUA_TABLIBNAME, luaopen_table},
                                  {LUA_STRLIBNAME, luaopen_string},
                                  {LUA_MATHLIBNAME, luaopen_math},
                                  {NULL, NULL}};
  for (const luaL_Reg *lib = libs; lib->func; lib++) {
    luaL_requiref(L, lib->name, lib->func, 1);
    lua_pop(L, 1);
  }
  int failed = argc > 1 ? luaL_loadstring(L, argv[1]) : luaL_loadbuffer(L, script, sizeof script, "bench");
  if (failed || lua_pcall(L, 0, 0, 0)) {
    printf("error: %s\n", lua_tostring(L, -1));
    return 1;
  }
  lua_close(L);
  return 0;
}
