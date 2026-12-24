// Answers that depend on how much memory was left and are right all the same.
//
// The sweep's rule is that a door either answers as it does with room to spare
// or says that there is not enough memory. An entry here is a third answer, and
// carries the reason it is not a defect. One that matches nothing is reported.

export const ACCEPTED = [
  {
    door: /error\((held|message|bare|meta)\)/,
    answer: /(\(error object is a table value\)|table: 0x…|a table with a message of its own|rendered by its __tostring)/,
    reason:
      'An error that is a table has no text of its own, and the text shown for it is made on the '
      + 'spot: a `message` field, a `__tostring`, an address. Making one allocates, so with nothing '
      + 'left the fixed text is what remains to say. The run failed either way, with the script\'s '
      + 'own error and not a stand-in for it.',
  },
];

export const acceptedEntry = (doorId, answer) =>
  ACCEPTED.find((e) => e.door.test(doorId) && e.answer.test(answer));
