// Node removes the types and runs the rest.
interface Animal {
  name: string;
  legs?: number;
}

const describe = <T extends Animal>({ name, legs = 4 }: T): string => `${name} has ${legs} legs`;
const animals: Animal[] = [{ name: 'dog' }, { name: 'bird', legs: 2 }];
console.log(animals.map(describe) as readonly string[]);
