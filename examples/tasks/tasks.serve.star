# Each user's tasks (EXTENSIONS.md, "Users"):
#
#     bin/starserve --journal=examples/tasks/tasks.journal examples/tasks/tasks.star
#
# signup.html's form posts to /user, which makes this a program with
# users: the server signs them up (it keeps only a hash of the password),
# logs them in and out (login.html, /logout), and gives every page `me`,
# the user logged in, and every form's relation the field `user`, the
# name of who posted it. Only a user can post (the server sends anyone
# else to the login page). A member with a field `owner` (or `user`) is
# only its owner's: the others' pages, forms and /api don't have it (the
# admins see all). What else each user may do is the program's to say.

# The users: what signup.html sends (the server checks that the name is
# free, and turns the password into its hash).
a user:
    name: ""
    password: ""

# Anyone may sign up (else only an admin could add users, at /admin/user).
anonymous_posts : ["user"]

# Who may use /admin, the pages the server makes for every reactive
# variable (EXTENSIONS.md, "Admin").
admins : ["alice"]

def owner(was, by):
    """Who owns a task: who made it; only they may change it."""
    if was != "" and was != by:
        fail("only %s can change this task" % was)
    return by

a task on task_request:
    id id: task_request.id    # a task's key is its request's
    owner: owner(task.owner ?? "", task_request.user)  # (?? "": a new task has none)
    title: task_request.title
    done: task_request.done ?? False
    updated: task_request.time
    del: (task_request.remove ?? "") == "yes"

# What the index page shows: open tasks first.
board : sorted(task, key = lambda t: (t.done, t.id))
open_count : len([t for t in task if not t.done])

# What the program prints in reaction to a post is shown on the page the
# post goes to next, as `messages` (Django's messages).
said : ("Deleted “%s”" if (task_request.remove ?? "") == "yes" else "Saved “%s”") % task_request.title
print(said)
_serve_sync : ""
print("%serve", "user", repr(user))
print("%serve", "user_error", repr(user_error))
print("%serve", "anonymous_posts", repr(anonymous_posts))
print("%serve", "admins", repr(admins))
print("%serve", "task", repr(task))
print("%serve", "task_error", repr(task_error))
print("%serve", "board", repr(board))
print("%serve", "open_count", repr(open_count))
print("%serve", "said", repr(said))
print("%serve", "task_request", repr(task_request))
print("%serve", "task_request_error", repr(task_request_error))
print("%serve", "sync", _serve_sync)
