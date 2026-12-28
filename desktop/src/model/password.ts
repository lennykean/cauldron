// A password that somebody can read out to a colleague.

const WORDS =
  'acorn agate alder amber anise apple arrow aspen autumn azure badge bagel balsa bamboo banjo barley basil beacon beech berry birch bison bloom bonsai breeze brick bronze brook button cabin cactus camel canal candle canoe canvas carbon cargo castle cedar cello cherry chess cider cinder citrus clover cobalt cocoa comet compass copper coral cotton cricket crocus crystal cumin cypress daisy dapple delta denim desert dolphin domino dragon drift dune eagle ebony echo elder ember emerald falcon feather fennel fern fiddle finch fjord flint forest fossil fox frost galaxy garnet gecko geyser ginger glacier granite grape gravel harbor hazel heron hickory honey horizon indigo iris island ivory jade jasmine jasper juniper kayak kelp kettle kiwi koala lagoon lantern larch lava lemon lichen lilac linen lotus lunar lupin magnet mango maple marble meadow melon mesa mint mirror mocha moss mustard nectar nickel nutmeg oasis ocean olive onyx opal orbit orchid otter oyster paprika parrot pebble pepper pigeon pine piston plum pocket pollen poppy prairie prism pumpkin quartz quill quince rabbit radish raven reef ribbon ridge river robin rocket rosemary saddle saffron sage salmon sandal sequoia shadow silver sorrel sparrow spruce summit sunset tango teapot thistle thunder tiger timber topaz tulip tundra turnip umber valley vanilla velvet violet walnut walrus willow winter wren yarrow zebra zephyr'.split(' ');

/** For example `amber-kelp-otter-5842`. */
export function madeUp(): string {
  const words = Array.from({ length: 3 }, () => WORDS[randomBelow(WORDS.length)]!);
  return [...words, String(1000 + randomBelow(9000))].join('-');
}

function randomBelow(end: number): number {
  const [value] = crypto.getRandomValues(new Uint32Array(1));
  return value! % end;
}

/** Whether a variable is one that nobody has to know before, so that anything will do. */
export const isPassword = (variable: string): boolean => /PASSWORD|PASSWD/i.test(variable);

/** What should not stand on the screen before somebody wants to see it. */
export const isSecret = (variable: string): boolean => /PASS(WORD|WD)?|SECRET|TOKEN|(^|_)KEY$/i.test(variable);
